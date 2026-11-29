import type { ApprovalPrompter } from "../keeper-approval.js";
import { approveKeeperAfterLaunch } from "./keeper-approval.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { HerdrRunner, HerdrStartRunner } from "../herdr.js";
import { createSystemStartTimeReader, type StartTimeReader } from "../launch-identity.js";
import { acquireLaunchLock, readLaunchRecord } from "../launch-record.js";
import { openPaneSession } from "../pane-backend.js";
import {
  findOccupiedSeat,
  realDirectoryPath,
  roomResolver,
  seatHarnessLabel,
  seatRoster,
  workerBelongsToRoom,
  type RoomResolver
} from "../seat-census.js";
import { resolveDataDir } from "../config.js";
import type { WorkerSpec } from "../server/adapter.js";
import { parseOpenCodeModelRef } from "../server/adapters/opencode-gate.js";
import type { ProcessLivenessReader } from "../server/daemon.js";
import { systemLaunchctl, type LaunchctlRunner } from "../server/launchd.js";
import { inspectServerState, prepareServerRoot } from "../server/root.js";
import { serverPaths } from "../server/run.js";
import {
  readServerSnapshot,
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
  "tt invite <harness> [--in ROOM] [--headless | --pane] [--model M] [--restricted] [--print] [--json]";

const ALLOWED_INVITE_OPTIONS = new Set([
  "in", "headless", "pane", "model", "restricted", "print", "json", "text", "agent"
]);

export interface InviteCommandOptions {
  approvalPrompter?: ApprovalPrompter;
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
  if (!trimmed) throw new Error("--model needs a value.");
  if (harness === "opencode") {
    parseOpenCodeModelRef(trimmed);
  }
  if (mode === "headless" && harness === "antigravity") {
    throw new Error("Set the model in Antigravity settings.");
  }
  if (mode === "headless" && harness === "grok") {
    throw new Error("Grok headless workers do not support --model; set the default model in Grok settings.");
  }
  return trimmed;
}

function chooseWorkerName(roomName: string, canonicalPath: string, harness: LaunchAgent, existing: readonly ServerWorkerStatus[]): string {
  const prefix = headlessPrefix(roomName);
  const label = agentLabel(harness);
  const base = `${prefix}-${label}`.slice(0, 48).replace(/-+$/, "");
  const conflict = existing.find((worker) => worker.worker_id === base);
  if (!conflict) return base;
  const hash = createHash("sha256").update(canonicalPath).digest("hex").slice(0, 6);
  const maxPrefix = Math.max(1, 48 - label.length - hash.length - 2);
  const disambiguated = `${prefix.slice(0, maxPrefix).replace(/-+$/, "") || "room"}-${label}-${hash}`;
  if (existing.some((worker) => worker.worker_id === disambiguated)) {
    throw new Error(`Worker name ${base} is already used by ${conflict.harness} in ${conflict.cwd}.`);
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
    throw new Error("--in needs a room.");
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

  // Target room resolved without joining; admission checked before any side effect.
  const room = resolveRoom();
  runtime.commands.assertRoomAdmission(room.room_id);

  // Detect pane host without mutating anything.
  const readMembers = () => runtime.commands.getRoomState({ room_id: room.room_id }).members;
  const panes = openPaneSession(env, {
    runner: options.runner,
    startRunner: options.startRunner,
    readMembers
  });

  if (wantPane && !panes.context) {
    throw new Error("Cannot invite a pane outside Herdr or tmux; omit --pane to start headless, or run inside Herdr or tmux.");
  }
  const mode: InviteMode = wantHeadless ? "headless" : wantPane ? "pane" : panes.context ? "pane" : "headless";
  const autoHeadless = !wantHeadless && !wantPane && mode === "headless";

  if (mode === "pane" && restricted) {
    throw new Error("--restricted applies to headless workers; add --headless. Pane launches use each harness's own permission defaults.");
  }
  const model = validateModelForInvite(harness, mode, getStringOption(parsed, "model"));

  const dataDir = resolveDataDir({ env });
  const members = readMembers();
  const snapshot = readServerSnapshot(dataDir, { env, liveness: options.liveness });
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

  const result = mode === "headless"
    ? await inviteHeadless(runtime, room, harness, identity, {
        env, platform, preview, restricted, model, autoHeadless, dataDir, options
      })
    : await invitePane(runtime, room, harness, identity, {
        env, platform, preview, model, dataDir, panes, readMembers, options
      });
  const launched = result.mode === "headless"
    ? result.status === "invited" && result.service.state !== "not_started" : Boolean(result.invite);
  const approval = launched && !preview
    ? await approveKeeperAfterLaunch(runtime, parsed, room.room_id, env, options.approvalPrompter) : undefined;
  const rendered = result.mode === "headless" ? renderHeadlessInvite(result) : renderPaneInvite(result);
  printResult(parsed, { ...result, ...approval }, () => [rendered, approval?.keeper_message].filter(Boolean).join("\n"));
}

/** Workers the census counts; a roster that cannot be read refuses the invite. */
function knownSeatWorkers(snapshot: ServerSnapshot): ServerWorkerStatus[] {
  const roster = seatRoster(snapshot);
  if (roster.kind === "unknown") throw new Error(`${roster.detail} Nothing was started.`);
  return roster.workers;
}

function inviteRoomResolver(runtime: Runtime): RoomResolver {
  return roomResolver((dir) => runtime.commands.peekRoomForPath({ context_path: dir }));
}

async function inviteHeadless(
  runtime: Runtime,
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

  const callerPath = workerSearchPath(env, options.homeDir, platform);
  const servicePath = matchingServiceSearchPath(dataDir, state.root, platform, options.homeDir);
  const searchPath = servicePath ? mergeSearchPaths(servicePath, callerPath) : callerPath;
  const workerEnv = { ...env, PATH: searchPath };

  const availability = checkHeadlessAgentAvailability(harness, workerEnv, options.homeDir, platform);
  if (!availability.ok) {
    throw new Error(`Cannot start ${agentLabel(harness)} headlessly here (${availability.reason}).`);
  }

  const resolveRoom = inviteRoomResolver(runtime);
  const planWorker = (workers: readonly ServerWorkerStatus[]): { workerId: string; action: "add" | "restart" } => {
    const occupied = findOccupiedSeat({
      harness,
      roomCanonicalPath: room.canonical_path,
      members: runtime.commands.getRoomState({ room_id: room.room_id }).members,
      workers,
      resolveRoom
    });
    if (occupied) throw new Error(occupied.detail);
    const same = workers.find((worker) =>
      worker.harness === harness && workerBelongsToRoom(worker.cwd, room.canonical_path, resolveRoom)
    );
    // The census above leaves only a stopped worker with no live generation.
    if (same) return { workerId: same.worker_id, action: "restart" };
    return { workerId: chooseWorkerName(roomName, cwd, harness, workers), action: "add" };
  };

  const buildNextSteps = (service: HeadlessService): string[] => {
    const next: string[] = [];
    if (service.state === "not_started" || service.state === "unknown") next.push(service.remedy);
    next.push(`Watch the room: tt chat ${shellQuote(cwd)}`);
    next.push("The worker joins within a minute; tt server status shows its startup.");
    return next;
  };

  if (preview) {
    const snapshot = readServerSnapshot(dataDir, { env, liveness: options.liveness });
    const planned = planWorker(knownSeatWorkers(snapshot));
    const daemon = snapshot.kind === "ready" ? snapshot.daemon : snapshot.kind === "none" ? "stopped" : "unknown";
    const service = planService(daemon, dataDir, state.root, platform, options.homeDir, launchctl);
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

  const inviteId = randomUUID();
  const root = prepareServerRoot(dataDir, env);
  // The room lock pane up, headless up and pane invite share; planWorker re-reads the census under it.
  const release = acquireLaunchLock(dataDir, room.canonical_path);
  let applied: { workerId: string; action: "added" | "restarted"; previousRow: ReturnType<ServerStore["worker"]> };
  let created: ReturnType<Runtime["commands"]["createRoomInvite"]>;
  try {
    const store = new ServerStore(serverPaths(root.dir).database);
    try {
      const at = new Date().toISOString();
      applied = store.transaction(() => {
        runtime.commands.assertRoomAdmission(room.room_id);
        const planned = planWorker(readServerWorkers(store.db));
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
        room_id: room.room_id,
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
            rollback.db.prepare("DELETE FROM workers WHERE worker_id = ?").run(applied.workerId);
          } else if (applied.previousRow) {
            rollback.db.prepare(
              `UPDATE workers
               SET spec_json = ?, desired = ?, desired_version = ?, fresh_next = ?, restart_next = ?, hold_reason = ?, next_start_at = ?
               WHERE worker_id = ?`
            ).run(
              applied.previousRow.spec_json,
              applied.previousRow.desired,
              applied.previousRow.desired_version,
              applied.previousRow.fresh_next,
              applied.previousRow.restart_next,
              applied.previousRow.hold_reason,
              applied.previousRow.next_start_at,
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
  const service = ensureService(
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
    room_id: room.room_id,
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
  if (service.state === "not_started") process.exitCode = 1;
  return result;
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
        next_steps: []
      };
      if (plan.status !== "ready") process.exitCode = 1;
      return result;
    }

    // Re-check admission & seat census under the launch lock before mutating anything.
    runtime.commands.assertRoomAdmission(room.room_id);
    const snapshot = readServerSnapshot(dataDir, { env, liveness: options.liveness });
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
      process.exitCode = 1;
      return result;
    }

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

    const startupAbort = new AbortController();
    const cancelStartup = () => startupAbort.abort();
    process.once("SIGINT", cancelStartup);
    process.once("SIGTERM", cancelStartup);
    let launch: WorkspaceLaunchResult;
    try {
      launch = await executeWorkspaceLaunch(plan, {
        runner: panes.runner,
        startRunner: panes.startRunner,
        signal: startupAbort.signal,
        readStartTime,
        readMembers: () => readMembers(),
        dataDir,
        record,
        joinTimeoutMs: options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS,
        sleep: options.sleep,
        now: options.now,
        onProgress: (message) => { process.stderr.write(`[tt invite] ${message}\n`); }
      });
    } catch (error) {
      runtime.commands.deleteUnjoinedRoomInvite(room.room_id, inviteId);
      throw error;
    } finally {
      process.off("SIGINT", cancelStartup);
      process.off("SIGTERM", cancelStartup);
    }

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
      next_steps: launch.next_steps
    };
    if (!ok) process.exitCode = 1;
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
  const modelText = result.model ? ` · model ${result.model}` : "";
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

export function renderPaneInvite(result: InvitePaneResult): string {
  const label = seatHarnessLabel(result.harness);
  const modelText = result.model ? ` · model ${result.model}` : "";
  if (result.status === "preview" && result.plan) {
    const lines = [`Invite preview: ${label} in a pane for #${result.room} (${result.canonical_path})${modelText}`];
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
  if (result.next_steps.length > 0) {
    lines.push("", "Next:", ...result.next_steps.map((step) => `  - ${step}`));
  }
  return lines.join("\n");
}
