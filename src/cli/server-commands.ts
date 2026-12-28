import { confirmCliHeadlessAccess } from "./headless-access.js";
import { readUpdateStatus, updateStatusLines } from "../update-status.js";
import { DOWN_ROOM_WORKER_REASON, downRoomRecoveryCommand } from "../server/down-room-recovery.js";
import { withDownRoomRecovery, withHeldDeliveries } from "../server/snapshot.js";
import { heldDeliveryLabel, heldDeliveryRemedy } from "../held-delivery.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDataDir } from "../config.js";
import { ProtocolError } from "../errors.js";
import { readPortalProfile } from "../portal-model.js";
import type { ProcessMetadata } from "../types.js";
import type { EnvReference, Harness, InterruptOutcome, WorkerPermissions, WorkerSpec } from "../server/adapter.js";
import { sendIntakePoke } from "../server/intake.js";
import { parseOpenCodeModelRef } from "../server/adapters/opencode-gate.js";
import { preflightWorkerExecutable } from "../server/executable.js";
import { builtinAdapters } from "../server/adapters/index.js";
import {
  defaultSleepSync,
  PREVIOUS_LAUNCHD_LABEL,
  pinPreviousLauncher,
  installLaunchAgent,
  launchAgentPath,
  launchAgentPlist,
  readInstalledLaunchAgent,
  readLaunchAgentRuntime,
  serverProgram,
  uninstallLaunchAgent,
  type InstallLaunchAgentOptions,
  type LaunchctlRunner,
  type ParsedLaunchAgentPlist
} from "../server/launchd.js";
import { isStandalone, isInstalledRelease, standaloneRoot } from "../standalone-mode.js";
import { installedPath } from "../installed-build.js";
import { createFileLog, runServer, serverPaths, systemProcessLiveness, TICK_INTERVAL_MS } from "../server/run.js";
import { acquireOwnerLock, readServerOwnerLock, resolveLiveServerSocket, type ProcessLivenessReader } from "../server/daemon.js";
import { createSystemProcessInspector, getCurrentProcessStartedAt, type ProcessInspector } from "../process-utils.js";
import { ARCHIVED_ROOM_WORKER_REASON, removeStoppedWorker, requestWorkerControl, type WorkerControlAction } from "../server/worker-control.js";
import { buildWorkerModelSnapshot, modelUpgradeMessage, requestWorkerModelChange, requiredModelCapability, type WorkerModelActionMode, type WorkerModelSnapshot } from "../server/worker-model.js";
import { parseWorkerModelCatalog, parseWorkerModelChange, ServerStore, type ControlRequestRow, type GenerationRow, type SteerMode, type SteerOutcome } from "../server/state.js";
import { findWorkerGcTarget, listReleasedManagedGuards, sharedHostBlocks } from "../server/membership-gc.js";
import { keeperServerBackupPath, resolveDatabasePath } from "../db.js";
import { openSqlite } from "../sqlite.js";
import { ageMs, durationLabel, waitingLabel } from "../server/worker-attention.js";
import { handleServerTurnCommand } from "./server-turn-commands.js";
import { formatWorkerTurn } from "./worker-turn-format.js";
import { recoveryLabel } from "../server/recovery.js";
import { folderMissing, hasUnrestrictedPermissions, readRoomPresence, readServerDaemonStatus, readServerWorkers, withRoomStaleness,
  workerTotals, type ServerWorkerStatus, type WorkerTotals } from "../server/snapshot.js";
import { formatTurnErrorLabel, holdRemedy, isAuthHold, staleLabel, staleRemedy } from "../server/hold-remedy.js";
import { modelEnvironment } from "../server/model-members.js";
import { modelsCommand, formatModels } from "./models.js";
import { readLiveServerCapabilities } from "../server/daemon.js";
import { isOperatorShellIdentity, deriveCliIdentity, resolveCliIdentity } from "./identity.js";
import { printResult } from "./output.js";
import { getStringOption, getStringOptions, hasOption, parseDurationMs, type ParsedCommand } from "./parser.js";
import { displayText, safeDetail } from "../server/approval-detail.js";
import { canonicalPath, inspectServerState, migrateServerState, prepareServerRoot, previousServerRoot, serverRootFor, workerStateDirectory, type ServerRoot } from "../server/root.js";
import { validateExplicitSocketDir } from "../server/socket-path.js";
import { installRenamedServer } from "../server/install-cutover.js";
import { isModelCredential, MODEL_CREDENTIAL_MESSAGE } from "../server/adapters/process.js";

// tt server: the optional managed headless server (docs/server.md).

export const SERVER_USAGE = [
  "tt server status | gc --dry-run",
  "tt server turn <worker> [--json] | watch <worker> [--since N] [--json]",
  "tt server add <worker> --harness claude|codex|grok|agy|opencode --cwd PATH [--model M] [--restricted | --permission-mode default|plan|bypassPermissions]",
  "  [--sandbox read-only|workspace-write|danger-full-access --approval on-request|untrusted|never] [--auto-interrupt-stalled] [--env NAME[=literal:VALUE]]",
  "  Headless workers bypass tool prompts by default. Use --restricted for standard harness permissions.",
  "tt server pause|resume|stop|remove <worker>",
  "tt server restart <worker> [--fresh]",
  "tt server stall-interrupt <worker> on|off [--json]",
  "tt server models <worker>|--harness H [--model M | --reset-model] [--effort E | --reset-effort] [--except IDs] [--retry ID] [--confirm ID]",
  "tt server models <worker> --refresh-catalog",
  "tt server models --result ID",
  "tt server model <worker> [<model> | --default | --cancel] [--mode next-turn|restart|fresh] [--yes] [--json]",
  "tt server interrupt <worker> [--reason TEXT] [--or-restart]",
  "tt server steer <worker> [<text> | --stdin] [--interrupt] [--timeout S]",
  "tt server steer --status <request-id> [--wait S]",
  "tt server approvals [show <approval-id>]",
  "tt server run | install [--print] | uninstall [--print] | migrate | logs [--lines N]"
].join("\n");

export class ServerCommandError extends Error {}

/** Said wherever a restricted worker is added, so nobody expects it to stop and ask. */
export const RESTRICTED_WORKER_NOTE =
  "Restricted: anything this harness would ask about is refused, not prompted. It can only do what its own settings already allow.";

const WORKER_ID = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const KNOWN_ACTIONS = new Set(["status", "approvals", "logs", "gc", "add", "pause", "resume", "stop", "restart", "stall-interrupt", "model", "models", "interrupt", "steer", "remove",
  "run", "install", "uninstall", "migrate", "watch", "turn"]);
const ALLOWED_OPTIONS: Record<string, ReadonlySet<string>> = {
  status: new Set(["json", "text", "agent"]),
  approvals: new Set(["json", "text", "agent"]),
  watch: new Set(["since", "json", "text"]),
  turn: new Set(["json", "text"]),
  logs: new Set(["json", "text", "agent", "lines"]),
  gc: new Set(["json", "text", "agent", "dry-run"]),
  add: new Set(["json", "text", "harness", "cwd", "model", "restricted", "permission-mode", "sandbox", "approval", "env", "resume", "auto-interrupt-stalled"]),
  pause: new Set(["json", "text"]),
  resume: new Set(["json", "text"]),
  stop: new Set(["json", "text"]),
  remove: new Set(["json", "text"]),
  restart: new Set(["json", "text", "fresh"]),
  "stall-interrupt": new Set(["json", "text"]),
  models: new Set(["refresh-catalog", "json", "text", "model", "effort", "reset-model", "reset-effort", "harness", "confirm", "result", "except", "retry"]),
  model: new Set(["json", "text", "default", "cancel", "mode", "yes", "fence"]),
  interrupt: new Set(["json", "text", "reason", "or-restart"]),
  steer: new Set(["json", "text", "stdin", "interrupt", "timeout", "status", "wait"]),
  run: new Set(["json", "text"]),
  install: new Set(["json", "text", "print"]),
  uninstall: new Set(["json", "text", "print"]),
  migrate: new Set(["json", "text"])
};
/** Removed with the human gate: a headless worker's prompts are denied at once, and nothing is left to decide. */
const REMOVED_ACTIONS = new Set(["approve", "deny", "reconcile"]);

export interface ServerCommandOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  program?: string[];
  launchctl?: LaunchctlRunner;
  liveness?: ProcessLivenessReader;
  inspector?: ProcessInspector;
  sleep?: (ms: number) => void;
  startupWaitMs?: number;
  watchSignal?: AbortSignal;
  interruptTimeoutMs?: number;
  interruptPollMs?: number;
}

export interface WorkerInterruptResult {
  worker: string;
  request_id: string;
  outcome: InterruptOutcome;
  restarted: boolean;
  generation: number | null;
  room_event_seq: number | null;
  timed_out?: boolean;
}

export function formatInterruptOutcome(result: WorkerInterruptResult): string {
  switch (result.outcome) {
    case "interrupted":
      return `Interrupted ${result.worker}${result.generation ? ` (generation #${result.generation}, session preserved)` : ""}.`;
    case "not_busy":
      return `${result.worker} is not running a turn.`;
    case "unsupported":
      return result.restarted
        ? `${result.worker} does not support live interrupt; restart requested (keeps session).`
        : `${result.worker} does not support live interrupt. Run \`tt server restart ${result.worker}\` to restart it on the same session, or retry with \`--or-restart\`.`;
    case "unconfirmed":
      return result.restarted
        ? `Interrupt for ${result.worker} was not confirmed; restart requested (keeps session).`
        : `Interrupt for ${result.worker} was not confirmed. Run \`tt server restart ${result.worker}\` to restart it on the same session, or retry with \`--or-restart\`.`;
  }
}

function authorizeWorkerControl(
  dataDir: string,
  cwd: string,
  actor: string,
  options: {
    isOperator?: boolean;
    processMetadata?: ProcessMetadata;
    liveGeneration?: { harness: string; session_id: string | null; pid: number; process_started_at: string } | null;
  } = {}
): { room_id: string | null; keeper_alias: string | null } {
  const isOperator = options.isOperator ?? actor.startsWith("human:");
  return readPortalProfile(dataDir, (service) => {
    if (!service) {
      if (isOperator) return { room_id: null, keeper_alias: null };
      throw new ProtocolError("operator_only", "Only the operator or this room's verified designated keeper can control its headless workers.");
    }
    return service.verifyWorkerOperator({
      cwd,
      agent_id: actor,
      is_operator: isOperator,
      process_metadata: options.processMetadata,
      live_generation: options.liveGeneration
    });
  });
}

export function setWorkerStallInterrupt(input: {
  dataDir: string;
  workerId: string;
  enabled: boolean;
  actor: string;
  isOperator: boolean;
}): { worker: string; auto_interrupt_stalled: boolean; desired_version: number } {
  if (!input.isOperator) {
    throw new ProtocolError("operator_only", "Only the operator can change stall auto-interrupt settings.");
  }
  const state = inspectServerState(input.dataDir);
  if (state.kind === "none") fail(`No worker named ${input.workerId}.`);
  if (state.kind === "legacy" || state.kind === "migrating") {
    fail(`Server state in ${state.root.dataDir} must move to ${state.root.dir} first: run \`tt server migrate\`.`);
  }
  if (state.kind === "rename_required") fail("Run `tt server install` to migrate the old worker state.");
  const store = openStore(state.root.dir);
  try {
    const row = store.setWorkerAutoInterruptStalled(input.workerId, input.enabled, input.actor, new Date().toISOString());
    return { worker: row.worker_id, auto_interrupt_stalled: input.enabled, desired_version: row.desired_version };
  } finally {
    store.close();
  }
}

export async function requestWorkerInterrupt(input: {
  dataDir: string;
  workerId: string;
  actor: string;
  isOperator?: boolean;
  processMetadata?: ProcessMetadata;
  reason?: string | null;
  orRestart?: boolean;
  liveness?: ProcessLivenessReader;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<WorkerInterruptResult> {
  const state = inspectServerState(input.dataDir);
  if (state.kind === "none") fail(`No worker named ${input.workerId}.`);
  if (state.kind === "legacy" || state.kind === "migrating") {
    fail(`Server state in ${state.root.dataDir} must move to ${state.root.dir} first: run \`tt server migrate\`.`);
  }
  if (state.kind === "rename_required") fail("Run `tt server install` to migrate the old worker state.");

  const paths = serverPaths(state.root.dir);
  const liveness = input.liveness ?? systemProcessLiveness();
  const store = openStore(state.root.dir);
  try {
    const worker = store.worker(input.workerId);
    if (!worker) fail(`No worker named ${input.workerId}.`);
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    const latest = store.latestGeneration(input.workerId);
    const liveGeneration = latest && latest.ended_at === null && latest.pid !== null && latest.process_started_at
      ? { harness: spec.harness, session_id: latest.session_id ?? null, pid: latest.pid, process_started_at: latest.process_started_at }
      : null;
    const isOperator = input.isOperator ?? input.actor.startsWith("human:");
    const auth = authorizeWorkerControl(input.dataDir, spec.cwd, input.actor, {
      isOperator,
      processMetadata: input.processMetadata,
      liveGeneration
    });

    if (readServerDaemonStatus(paths.lock, liveness) !== "running") {
      fail("The server is not running; start it or check `tt server status`.");
    }

    const requestId = randomUUID();
    const reason = input.reason?.trim() ? input.reason.trim() : null;
    store.createControlRequest({
      request_id: requestId,
      worker_id: input.workerId,
      kind: "interrupt",
      actor: input.actor,
      keeper_alias: auth.keeper_alias,
      reason,
      or_restart: Boolean(input.orRestart),
      authorized_generation: latest && latest.ended_at === null ? latest.generation : null,
      authorized_desired_version: worker.desired_version,
      authorized_room_id: auth.room_id,
      authorized_is_operator: isOperator,
      authorized_process_json: !isOperator && input.processMetadata ? JSON.stringify(input.processMetadata) : null,
      created_at: new Date().toISOString()
    });

    const socketPath = resolveLiveServerSocket(paths, liveness);
    if (socketPath) {
      await sendIntakePoke(socketPath);
    }

    const timeoutMs = input.timeoutMs ?? 15_000;
    const pollMs = Math.max(10, input.pollMs ?? 50);
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const row = store.controlRequest(requestId);
      if (row && (row.state === "completed" || row.state === "failed")) {
        if (row.state === "failed" && row.error === "authorization_revoked") {
          throw new ProtocolError("operator_only", "Interrupt authorization is no longer valid for this worker.");
        }
        return {
          worker: input.workerId,
          request_id: requestId,
          outcome: (row.outcome as InterruptOutcome | null) ?? "unconfirmed",
          restarted: row.restarted === 1,
          generation: row.generation,
          room_event_seq: row.room_event_seq
        };
      }
      if (Date.now() >= deadline) {
        return {
          worker: input.workerId,
          request_id: requestId,
          outcome: "unconfirmed",
          restarted: false,
          generation: null,
          room_event_seq: null,
          timed_out: true
        };
      }
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  } finally {
    store.close();
  }
}

export const MAX_STEER_BODY_BYTES = 8 * 1024;
const STEER_WAIT_MS = 2000;
const STEER_MAX_WAIT_MS = 120_000;

export interface WorkerSteerResult {
  worker: string;
  request_id: string;
  status: "queued" | SteerOutcome;
  how: SteerMode | null;
  generation: number | null;
  native_turn_id: string | null;
  error: string | null;
  room_event_seq: number | null;
}

function steerResult(row: ControlRequestRow): WorkerSteerResult {
  return {
    worker: row.worker_id, request_id: row.request_id,
    status: row.state === "pending" || row.state === "running" ? "queued" : row.outcome as SteerOutcome,
    how: row.delivery_mode, generation: row.generation, native_turn_id: row.native_turn_id,
    error: row.error, room_event_seq: row.room_event_seq
  };
}

export function formatSteerOutcome(result: WorkerSteerResult): string {
  const worker = displayText(result.worker, 80);
  if (result.status === "accepted") {
    const how = result.how === "steered" ? "mid-turn" : result.how === "after_interrupt" ? "after interrupt" : "next turn";
    return `Steer accepted by ${worker} (${how}, generation #${result.generation}).`;
  }
  if (result.status === "queued") return `Steer queued for ${worker}. Check with tt server steer --status ${result.request_id}.`;
  const detail = result.error ? ` (${displayText(result.error, 80).replaceAll("_", " ")})` : "";
  return result.status === "uncertain"
    ? `Steer delivery to ${worker} is uncertain${detail}. Check the worker before sending again.`
    : `Steer ${result.status === "rejected" ? "rejected by" : "not delivered to"} ${worker}${detail}.`;
}

async function waitSteer(read: () => ControlRequestRow | null, waitMs: number, pollMs = 50): Promise<WorkerSteerResult> {
  const deadline = Date.now() + Math.min(Math.max(waitMs, 0), STEER_MAX_WAIT_MS);
  while (true) {
    const row = read();
    if (!row || row.kind !== "steer") fail("No such steer request.");
    const result = steerResult(row);
    const remaining = deadline - Date.now();
    if (result.status !== "queued" || remaining <= 0) return result;
    await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(10, pollMs), remaining)));
  }
}

export async function requestWorkerSteer(input: {
  dataDir: string; workerId: string; actor: string; isOperator?: boolean; processMetadata?: ProcessMetadata;
  text: string; interrupt?: boolean; liveness?: ProcessLivenessReader; timeoutMs?: number; pollMs?: number;
}): Promise<WorkerSteerResult> {
  const text = input.text.trim();
  if (!text || text.includes("\0")) fail("A steer needs non-empty text without NUL bytes.");
  if (Buffer.byteLength(text, "utf8") > MAX_STEER_BODY_BYTES) fail("A steer can contain at most 8 KiB of UTF-8 text.");
  const state = inspectServerState(input.dataDir);
  if (state.kind !== "ready") fail("No active server state. Check tt server status.");
  const paths = serverPaths(state.root.dir);
  const liveness = input.liveness ?? systemProcessLiveness();
  const store = openStore(state.root.dir);
  try {
    const worker = store.worker(input.workerId);
    if (!worker) fail(`No worker named ${input.workerId}.`);
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    const g = store.latestGeneration(input.workerId);
    const liveGeneration = g && g.ended_at === null && g.pid !== null && g.process_started_at
      ? { harness: spec.harness, session_id: g.session_id, pid: g.pid, process_started_at: g.process_started_at } : null;
    const isOperator = input.isOperator ?? input.actor.startsWith("human:");
    const auth = authorizeWorkerControl(input.dataDir, spec.cwd, input.actor, {
      isOperator, processMetadata: input.processMetadata, liveGeneration
    });
    if (readServerDaemonStatus(paths.lock, liveness) !== "running") fail("The server is not running. Check tt server status.");
    const requestId = randomUUID();
    store.createControlRequest({
      request_id: requestId, worker_id: input.workerId, kind: "steer", actor: input.actor,
      keeper_alias: auth.keeper_alias, steer_text: text, interrupt_first: input.interrupt,
      authorized_generation: liveGeneration ? g!.generation : null, authorized_desired_version: worker.desired_version,
      authorized_room_id: auth.room_id, authorized_is_operator: isOperator,
      authorized_process_json: !isOperator && input.processMetadata ? JSON.stringify(input.processMetadata) : null,
      created_at: new Date().toISOString()
    });
    const socket = resolveLiveServerSocket(paths, liveness);
    if (socket) await sendIntakePoke(socket);
    return await waitSteer(() => store.controlRequest(requestId), input.timeoutMs ?? STEER_WAIT_MS, input.pollMs);
  } finally {
    store.close();
  }
}

async function readSteerStatus(parsed: ParsedCommand, dataDir: string, requestId: string): Promise<WorkerSteerResult> {
  const state = inspectServerState(dataDir);
  if (state.kind !== "ready") fail("No such steer request.");
  const db = openSqlite(serverPaths(state.root.dir).database, { readonly: true, timeout: 500 });
  try {
    const columns = db.prepare<[], { name: string }>("PRAGMA table_info(control_requests)").all();
    if (!columns.some(column => column.name === "steer_text")) fail("No such steer request.");
    const query = db.prepare<[string], ControlRequestRow>("SELECT * FROM control_requests WHERE request_id = ? AND kind = 'steer'");
    const workerQuery = db.prepare<[string], { spec_json: string }>("SELECT spec_json FROM workers WHERE worker_id = ?");
    const generationQuery = db.prepare<[string], Pick<GenerationRow, "pid" | "session_id" | "process_started_at">>(`SELECT
      pid, session_id, process_started_at FROM generations WHERE worker_id = ? AND ended_at IS NULL ORDER BY generation DESC LIMIT 1`);
    const identity = resolveCliIdentity(parsed, { ...process.env, TT_HARNESS_EXPORT: "1" });
    const initial = query.get(requestId);
    if (!initial) fail("No such steer request.");
    const read = () => {
      const row = query.get(requestId);
      const worker = row && workerQuery.get(row.worker_id);
      if (!row || !worker) return null;
      const spec = JSON.parse(worker.spec_json) as WorkerSpec;
      const generation = generationQuery.get(row.worker_id);
      const liveGeneration = generation && generation.pid !== null && generation.process_started_at
        ? { harness: spec.harness, session_id: generation.session_id, pid: generation.pid,
          process_started_at: generation.process_started_at } : null;
      const auth = authorizeWorkerControl(dataDir, spec.cwd, identity.identity.agent_id, {
        isOperator: identity.source === "human_cli_default", processMetadata: identity.identity.process_metadata, liveGeneration
      });
      if (identity.source !== "human_cli_default" && auth.room_id !== row.authorized_room_id) {
        throw new ProtocolError("operator_only", "This steer belongs to another room.");
      }
      return row;
    };
    return await waitSteer(read, steerWaitOption(parsed, "wait", 0));
  } finally {
    db.close();
  }
}

function steerWaitOption(parsed: ParsedCommand, name: "wait" | "timeout", fallback: number): number {
  const value = parsed.options.get(name);
  if (value === undefined) return fallback;
  if (value === true) fail(`--${name} needs a duration.`);
  const ms = parseDurationMs(value);
  if (!Number.isSafeInteger(ms) || ms > STEER_MAX_WAIT_MS) fail(`--${name} must be between 0 and 120 seconds.`);
  return ms;
}

async function readSteerStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_STEER_BODY_BYTES) fail("A steer can contain at most 8 KiB of UTF-8 text.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function fail(message: string): never {
  throw new ServerCommandError(message);
}

function openStore(stateDir: string): ServerStore {
  return new ServerStore(serverPaths(stateDir).database);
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

/** NAME passes the server's own value through; a literal value is named explicitly and is never a secret. */
export function parseEnvReference(raw: string): EnvReference {
  const [name, source] = raw.split(/=(.*)/s, 2);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${name} is not an environment variable name.`);
  if (name.startsWith("TT_SERVER_")) fail(`${name} is set by the server.`);
  if (isModelCredential(name)) fail(MODEL_CREDENTIAL_MESSAGE(name));
  if (source === undefined) return { name, from: "inherit" };
  if (source.startsWith("literal:")) return { name, from: "literal", value: source.slice(8) };
  fail(`--env ${name} takes literal:VALUE (only for values that are not secret).`);
}

/** A start is checked against the worker's room in the write that requests it: an archived room's workers stay stopped. */
function controlWorker(store: ServerStore, dataDir: string, action: WorkerControlAction, worker: string, actor: string, at: string, fresh = false) {
  const rooms = readRoomPresence(dataDir);
  try {
    return requestWorkerControl(store, action, worker, actor, at, fresh, rooms.roomArchived);
  } finally {
    rooms.close();
  }
}

function describeStatus(store: ServerStore, dataDir: string) {
  const rooms = readRoomPresence(dataDir);
  let workers: Array<Omit<ServerWorkerStatus, "generation_process_started_at" | "created_at">>;
  try {
    workers = withHeldDeliveries(withDownRoomRecovery(withRoomStaleness(readServerWorkers(store.db), rooms.roomOpen), rooms.downRoom), rooms.heldDeliveries())
      .map(({ generation_process_started_at: _startedAt, bootstrap_hold_at: _heldAt, created_at: _createdAt,
        outstanding_inputs: _outstanding, oldest_outstanding_at: _oldest, queue_unknown: _unknown, ...worker }) => worker);
  } finally {
    rooms.close();
  }
  return {
    summary: workerTotals(workers),
    workers,
    recent_requests: store.recentApprovals().map((approval) => ({ approval_id: approval.approval_id, worker_id: approval.worker_id,
      generation: approval.generation, tool: approval.tool, summary: approval.summary, status: approval.status,
      requested_at: approval.requested_at }))
  };
}

/** Running never includes held, paused, stopped or folder-missing workers; those are counted on their own. */
export function workerTotalsLine(totals: WorkerTotals): string {
  return [`Workers: ${totals.running} running`, `${totals.held} held`, `${totals.stale} stale`,
    `${totals.folder_missing} folder missing`, ...(totals.paused ? [`${totals.paused} paused`] : []),
    ...(totals.stopped ? [`${totals.stopped} stopped`] : [])].join(" · ");
}

function cliEntry(): string {
  return installedPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js"));
}

function currentServerProgram(): string[] {
  return serverProgram({
    standalone: isStandalone(),
    execPath: process.execPath,
    cliEntry: cliEntry(),
    releaseRoot: isStandalone() && isInstalledRelease() ? standaloneRoot() : null
  });
}

/**
 * Installs and starts the macOS user agent for this data directory's prepared
 * root, as tt server install does. Returns the plist path.
 */
export function installServerService(dataDir: string, root: ServerRoot,
  options: Omit<InstallLaunchAgentOptions, "program" | "dataDir" | "logPath" | "stateBase"> & { program?: string[] } = {}): string {
  const program = options.program ?? currentServerProgram();
  const socketBase = options.socketBase ?? validateExplicitSocketDir(root.dir) ?? undefined;
  // The agent resolves the very root installed here, whatever its HOME or default base would be.
  return installLaunchAgent({ program, dataDir, logPath: serverPaths(root.dir).launchdLog,
    stateBase: path.dirname(root.dir), ...(socketBase ? { socketBase } : {}), searchPath: process.env.PATH, ...options });
}

interface DaemonSummary {
  pid: number | null;
  program: string | null;
  program_args: string[] | null;
  data_dir: string | null;
  state_dir: string | null;
}

/**
 * Workers a server restart stops and starts again: a live process, or one that
 * should run and can. A held worker, or one whose folder is gone, does not start.
 */
function countActiveWorkersInDb(databasePath: string): number {
  if (!fs.existsSync(databasePath)) return 0;
  try {
    const db = openSqlite(databasePath, { readonly: true, timeout: 1_000 });
    try {
      const rows = db.prepare<[], { spec_json: string; desired: string; hold_reason: string | null; live: number }>(`
        SELECT w.spec_json, w.desired, w.hold_reason,
          EXISTS (SELECT 1 FROM generations g WHERE g.worker_id = w.worker_id AND g.ended_at IS NULL) AS live
        FROM workers w
      `).all();
      return rows.filter((row) => {
        if (row.live) return true;
        if (row.desired !== "running" || row.hold_reason) return false;
        try { return !folderMissing((JSON.parse(row.spec_json) as WorkerSpec).cwd); } catch { return false; }
      }).length;
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}

function previousProcessCount(database: string, liveness: ProcessLivenessReader): { live: number; uncertain: number } {
  if (!fs.existsSync(database)) return { live: 0, uncertain: 0 };
  const db = openSqlite(database, { readonly: true, timeout: 1_000 });
  try {
    const generations = db.prepare<[], { pid: number | null; process_started_at: string | null }>(`
      SELECT DISTINCT pid, process_started_at FROM generations WHERE ended_at IS NULL
    `).all();
    let live = 0, uncertain = 0;
    for (const { pid, process_started_at: startedAt } of generations) {
      const state = pid && startedAt ? liveness(pid, startedAt) : "unknown";
      if (state === "alive") live++;
      if (state === "unknown") uncertain++;
    }
    return { live, uncertain };
  } finally { db.close(); }
}

function resolvePlistRoot(plist: ParsedLaunchAgentPlist): ServerRoot | null {
  if (!plist.dataDir) return null;
  try {
    const env = plist.stateBase
      ? { ...process.env, TT_SERVER_STATE_DIR: plist.stateBase }
      : process.env;
    return serverRootFor(plist.dataDir, env);
  } catch {
    return null;
  }
}

function inspectRunningDaemon(
  root: ServerRoot,
  existing: { parsed: ParsedLaunchAgentPlist } | null,
  options: ServerCommandOptions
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

  const candidates: Array<{ root: ServerRoot; fromPlist: boolean }> = [];
  const plistRoot = existing ? resolvePlistRoot(existing.parsed) : null;
  if (plistRoot) candidates.push({ root: plistRoot, fromPlist: true });
  if (!plistRoot || plistRoot.dir !== root.dir) candidates.push({ root, fromPlist: false });

  let running: (DaemonSummary & { process_started_at: string | null }) | null = null;
  let runningDb: string | null = null;
  for (const candidate of candidates) {
    const candidatePaths = serverPaths(candidate.root.dir);
    const owner = readServerOwnerLock(candidatePaths.lock);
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
    runningDb = plistRoot ? serverPaths(plistRoot.dir).database : serverPaths(root.dir).database;
  }

  const workersToRestart = running && runningDb
    ? countActiveWorkersInDb(runningDb)
    : runtime.loaded && plistRoot
      ? countActiveWorkersInDb(serverPaths(plistRoot.dir).database)
      : 0;

  return { running, loaded: runtime.loaded, workersToRestart };
}

function waitForStartedDaemon(
  root: ServerRoot,
  previous: { pid: number | null; process_started_at: string | null } | null,
  program: string[],
  options: ServerCommandOptions
): DaemonSummary {
  const paths = serverPaths(root.dir);
  const liveness = options.liveness ?? systemProcessLiveness();
  const inspector = options.inspector ?? createSystemProcessInspector({ cacheTtlMs: 0 });
  const sleep = options.sleep ?? defaultSleepSync;
  const waitMs = options.startupWaitMs ?? (options.launchctl ? 0 : 2_500);
  const deadline = Date.now() + Math.max(0, waitMs);
  const fallbackProgram = program.join(" ");

  for (;;) {
    const owner = readServerOwnerLock(paths.lock);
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

function previewMembershipGc(dataDir: string, paths: ReturnType<typeof serverPaths>) {
  const empty = { workers: [], guardians: [] };
  const dbPath = resolveDatabasePath({ dataDir });
  const liveness = systemProcessLiveness();
  const liveSocket = resolveLiveServerSocket(paths, liveness);
  if (!fs.existsSync(dbPath) || !fs.existsSync(paths.database) || !liveSocket) return empty;
  const rooms = openSqlite(dbPath, { readonly: true, timeout: 1_000 });
  try {
    if (!rooms.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'managed_room_memberships'").get()) return empty;
    const server = openSqlite(paths.database, { readonly: true, timeout: 1_000 });
    try {
      const generations = server.prepare<[], GenerationRow & { desired: string; restart_next: number; desired_version: number }>(`
        SELECT g.*, w.desired, w.restart_next, w.desired_version FROM generations g JOIN workers w ON w.worker_id = g.worker_id
        WHERE g.ended_at IS NULL ORDER BY g.worker_id`).all();
      const host = os.hostname();
      const inspector = createSystemProcessInspector({ cacheTtlMs: 0 });
      const targetOf = (generation: typeof generations[number]) => {
        if (generation.desired !== "running" || generation.restart_next) return null;
        const target = findWorkerGcTarget(rooms, host, liveSocket, generation, new Date(), generation.desired_version);
        return target && liveness(target.pid, target.process_started_at) === "alive" ? target : null;
      };
      // A shared host is listed only when every live generation on it is a target.
      const workers = generations.flatMap(generation => {
        const target = targetOf(generation);
        if (!target || sharedHostBlocks(generations, generation, peer => targetOf(peer) !== null)) return [];
        return [target];
      });
      const guardians = listReleasedManagedGuards(rooms, host, liveSocket).filter(guard => {
        const current = inspector.inspect(guard.pid);
        return current?.ppid === 1 && current.startTime?.trim() === guard.process_started_at;
      });
      return { workers, guardians };
    } finally { server.close(); }
  } finally { rooms.close(); }
}

function renameGuards() {
  const startedAt = getCurrentProcessStartedAt();
  if (!startedAt?.trim()) fail("Can't read this process's start time, so it can't hold the server's locks.");
  const liveness = systemProcessLiveness();
  return { liveness, acquireLock: (lock: string) =>
    acquireOwnerLock(lock, { pid: process.pid, process_started_at: startedAt }, liveness) };
}

/** Complete an existing on-disk upgrade before a new client opens rooms.sqlite. */
export function upgradeWorkerService(program?: string[]): boolean {
  if (process.env.TT_DISABLE_SERVER_UPGRADE === "1") return false;
  const dataDir = resolveDataDir();
  const previous = process.platform === "darwin" ? readInstalledLaunchAgent(undefined, true) : null;
  const state = inspectServerState(dataDir);
  if (previous?.parsed.dataDir && canonicalPath(previous.parsed.dataDir) !== state.root.dataDir) {
    if (state.kind !== "rename_required") return false;
    fail("The previous launchd job serves a different data directory; migrate it separately.");
  }
  if (state.kind !== "rename_required" && !previous) return false;
  if (process.env.TT_SUPERVISOR_ENDPOINT || process.env.TT_SUPERVISOR_PROCESS_FILE || process.env.TT_SUPERVISOR_TOKEN) {
    fail("Finish the server upgrade from an operator shell; an old managed worker cannot restart its own service.");
  }
  const root = state.root;
  const guards = renameGuards();
  if (previous) {
    pinPreviousLauncher();
    installRenamedServer(root, guards, { program: program ?? currentServerProgram(),
      dataDir: root.dataDir, stateBase: path.dirname(root.dir), logPath: serverPaths(root.dir).launchdLog,
      searchPath: process.env.PATH, preserveStopped: true });
  } else {
    migrateServerState(dataDir, guards);
  }
  return true;
}

export async function handleServerCommand(parsed: ParsedCommand, options: ServerCommandOptions = {}): Promise<void> {
  const dataDir = resolveDataDir();
  const action = parsed.positionals[0] ?? "status";
  const turnRead = action === "watch" || action === "turn";
  const now = () => new Date().toISOString();
  // Unknown and removed actions refuse before anything is resolved or created.
  if (REMOVED_ACTIONS.has(action)) {
    fail(`tt server ${action} was removed: a supervised worker's permission prompts are denied at once, ` +
      "so nothing waits on a decision. See `tt server approvals` for what was denied.");
  }
  if (!KNOWN_ACTIONS.has(action)) fail(`Unknown server action ${action}.\n${SERVER_USAGE}`);
  if (turnRead && hasOption(parsed, "agent")) fail(`tt server ${action} does not accept --agent.`);
  if (!["status", "approvals", "logs", "gc"].includes(action) && getStringOption(parsed, "agent")) {
    fail(`Change the server (${action}) does not accept --agent.`);
  }
  const allowed = ALLOWED_OPTIONS[action];
  for (const key of parsed.options.keys()) {
    if (!allowed.has(key)) {
      fail(`Unknown option --${key} for tt server ${action}.\n${SERVER_USAGE}`);
    }
  }
  if ((action === "install" || action === "uninstall") && parsed.positionals.length !== 1) {
    fail(`tt server ${action} does not take positional arguments.`);
  }
  if (action === "add") {
    if (parsed.positionals.length !== 2) {
      fail("Usage: tt server add <worker> --harness claude|codex|grok|agy|opencode --cwd PATH [options]");
    }
    if (hasOption(parsed, "auto-interrupt-stalled")) {
      if (parsed.options.get("auto-interrupt-stalled") !== true) {
        fail("--auto-interrupt-stalled does not take a value; use tt server stall-interrupt <worker> on|off.");
      }
      const resolved = resolveCliIdentity(parsed, { ...process.env, TT_HARNESS_EXPORT: "1" });
      if (resolved.source !== "human_cli_default") {
        throw new ProtocolError("operator_only", "Only the operator can enable stall auto-interrupt.");
      }
    }
  }
  // Reading never creates state; writing prepares the protected root, and both
  // refuse while older state in the data directory still waits to move.
  const preview = (action === "install" || action === "uninstall") && hasOption(parsed, "print");
  const readOnly = ["status", "approvals", "logs", "gc"].includes(action) || turnRead || preview;
  const state = inspectServerState(dataDir);
  if (readOnly && (state.kind === "legacy" || state.kind === "migrating")) {
    fail(`Server state in ${state.root.dataDir} must move to ${state.root.dir} first: run \`tt server migrate\`.`);
  }
  const previous = action === "install" ? readInstalledLaunchAgent(options.homeDir, true) : null;
  const renameInstall = action === "install" && (state.kind === "rename_required" || Boolean(previous));
  if (readOnly && action !== "install" && state.kind === "rename_required") fail("Run `tt server install` to migrate the old worker state.");
  const root = readOnly || renameInstall || action === "migrate" || action === "uninstall" || action === "interrupt" || action === "steer" || action === "stall-interrupt" ? state.root : prepareServerRoot(dataDir);
  const paths = serverPaths(root.dir);

  if (turnRead) {
    if (state.kind === "none") fail("No workers.");
    if (parsed.positionals.length !== 2) fail(`Use tt server ${action} <worker>.`);
    await handleServerTurnCommand(parsed, root, action, { liveness: options.liveness, signal: options.watchSignal });
    return;
  }

  if (action === "steer") {
    if (hasOption(parsed, "agent")) fail("tt server steer does not accept --agent.");
    if (hasOption(parsed, "status")) {
      const id = getStringOption(parsed, "status");
      if (!id || parsed.positionals.length !== 1 || ["stdin", "interrupt", "timeout"].some(flag => hasOption(parsed, flag))) {
        fail("Usage: tt server steer --status <request-id> [--wait S]");
      }
      const result = await readSteerStatus(parsed, dataDir, id);
      printResult(parsed, result, () => formatSteerOutcome(result));
      return;
    }
    const workerId = workerArg(parsed);
    const stdin = hasOption(parsed, "stdin");
    if (hasOption(parsed, "wait") || (stdin && parsed.positionals.length > 2)) {
      fail("Usage: tt server steer <worker> [<text> | --stdin] [--interrupt] [--timeout S]");
    }
    const text = stdin ? await readSteerStdin() : parsed.positionals.slice(2).join(" ");
    const identity = resolveCliIdentity(parsed, { ...process.env, TT_HARNESS_EXPORT: "1" });
    const result = await requestWorkerSteer({ dataDir, workerId, text, interrupt: hasOption(parsed, "interrupt"),
      actor: identity.identity.agent_id, processMetadata: identity.identity.process_metadata,
      isOperator: identity.source === "human_cli_default", liveness: options.liveness,
      timeoutMs: steerWaitOption(parsed, "timeout", STEER_WAIT_MS) });
    printResult(parsed, result, () => formatSteerOutcome(result));
    return;
  }
  if (action === "interrupt") {
    if (hasOption(parsed, "agent")) fail("Change the server (interrupt) does not accept --agent.");
    if (parsed.positionals.length !== 2) fail("Usage: tt server interrupt <worker> [--reason TEXT] [--or-restart]");
    if (parsed.options.get("reason") === true) fail("--reason needs text.");
    const resolved = resolveCliIdentity(parsed, { ...process.env, TT_HARNESS_EXPORT: "1" });
    const result = await requestWorkerInterrupt({
      dataDir,
      workerId: workerArg(parsed),
      actor: resolved.identity.agent_id,
      isOperator: resolved.source === "human_cli_default",
      processMetadata: resolved.identity.process_metadata,
      reason: getStringOption(parsed, "reason"),
      orRestart: hasOption(parsed, "or-restart"),
      liveness: options.liveness,
      timeoutMs: options.interruptTimeoutMs,
      pollMs: options.interruptPollMs
    });
    printResult(parsed, result, () => formatInterruptOutcome(result));
    return;
  }
  if (action === "stall-interrupt") {
    if (hasOption(parsed, "agent")) fail("Change the server (stall-interrupt) does not accept --agent.");
    if (parsed.positionals.length !== 3) fail("Usage: tt server stall-interrupt <worker> on|off");
    const resolved = resolveCliIdentity(parsed, { ...process.env, TT_HARNESS_EXPORT: "1" });
    const workerId = workerArg(parsed);
    const mode = parsed.positionals[2]?.trim().toLowerCase();
    if (mode !== "on" && mode !== "off") fail("Usage: tt server stall-interrupt <worker> on|off");
    const enabled = mode === "on";
    const result = setWorkerStallInterrupt({
      dataDir,
      workerId,
      enabled,
      actor: resolved.identity.agent_id,
      isOperator: resolved.source === "human_cli_default"
    });
    printResult(parsed, result, () => enabled
      ? `${result.worker}: opt-in bounded stall auto-interrupt enabled (cancels stalled model turn once; never auto-restarts).`
      : `${result.worker}: stall auto-interrupt disabled (model silence notifies only).`);
    return;
  }
  if (action === "gc") {
    if (!hasOption(parsed, "dry-run") || parsed.positionals.length !== 1) fail("Use tt server gc --dry-run to preview automatic cleanup.");
    const result = previewMembershipGc(dataDir, paths);
    printResult(parsed, result, () => [
      ...result.workers.map(target => `${target.worker_id}#${target.generation} (pid ${target.pid}) · ${target.reason}`),
      ...result.guardians.map(guard => `Guardian for ${guard.agent_id} (pid ${guard.pid}) · lease ended`)
    ].join("\n") || "No eligible worker or orphaned guardian.");
    return;
  }
  if (action === "run") {
    await runServer({ dataDir, adapters: builtinAdapters(), log: createFileLog(paths.log) });
    return;
  }
  if (action === "install") {
    const program = options.program ?? currentServerProgram();
    const stateBase = path.dirname(root.dir);
    const socketBase = validateExplicitSocketDir(root.dir) ?? undefined;
    const searchPath = process.env.PATH;
    const plistPath = launchAgentPath(options.homeDir);
    const existing = readInstalledLaunchAgent(options.homeDir);
    const before = inspectRunningDaemon(root, existing, options);
    const priorRoot = renameInstall ? previousServerRoot(root) : null;
    const priorJob = previous ? readLaunchAgentRuntime(options.launchctl, PREVIOUS_LAUNCHD_LABEL) : null;
    const oldDaemon = priorJob?.loaded ? {
      pid: priorJob.pid, program: priorJob.program, program_args: previous?.parsed.program ?? null,
      data_dir: previous?.parsed.dataDir ?? null, state_dir: priorRoot
    } : null;
    const workers = priorRoot ? countActiveWorkersInDb(path.join(priorRoot, "supervisor.sqlite")) : before.workersToRestart;
    if (preview) {
      const installPath = previous?.parsed.searchPath ?? searchPath;
      const plist = launchAgentPlist({ program, dataDir, logPath: paths.launchdLog, stateBase, ...(socketBase ? { socketBase } : {}), searchPath: installPath });
      const cutover = renameInstall ? {
        previous_label: previous?.parsed.label ?? null,
        previous_plist: previous?.path ?? null,
        retired_plist: previous ? `${previous.path}.retired` : null,
        previous_state_dir: priorRoot,
        previous_loaded: priorJob?.loaded ?? false,
        processes_to_stop: priorRoot ? previousProcessCount(path.join(priorRoot, "supervisor.sqlite"),
          options.liveness ?? systemProcessLiveness()) : { live: 0, uncertain: 0 },
        room_migrations: [47, 48],
        room_backup: keeperServerBackupPath(resolveDatabasePath({ dataDir }))
      } : null;
      const result = {
        status: "preview" as const,
        action: "install" as const,
        plist_path: plistPath,
        plist,
        program,
        data_dir: dataDir,
        state_dir: root.dir,
        state_base: stateBase,
        path: installPath ?? null,
        log: paths.launchdLog,
        daemon_log: paths.log,
        existing_plist: existing ? {
          program: existing.parsed.program,
          data_dir: existing.parsed.dataDir,
          state_base: existing.parsed.stateBase,
          path: existing.parsed.searchPath
        } : null,
        ...(cutover ? { cutover } : {}),
        running_daemon: oldDaemon ?? stripStartTime(before.running),
        workers_to_restart: workers
      };
      printResult(parsed, result, () => [
        "Server install preview (nothing was written or restarted):",
        `  Plist:     ${result.plist_path}`,
        ...(cutover ? [
          `  Boot out:  ${cutover.previous_loaded ? cutover.previous_label : "none (previous job is unloaded)"}`,
          `  Processes: ${cutover.processes_to_stop.live} live, ${cutover.processes_to_stop.uncertain} unverified`,
          `  State copy: ${cutover.previous_state_dir ?? "(none)"} -> ${root.dir}`,
          `  Retire:    ${cutover.previous_plist ?? "(none)"} -> ${cutover.retired_plist ?? "(none)"}`,
          `  Room DB:   migrations 47 and 48; backup ${cutover.room_backup}`
        ] : []),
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
    const file = renameInstall ? installRenamedServer(root, renameGuards(), {
      program, dataDir: root.dataDir, stateBase, searchPath, logPath: paths.launchdLog,
      launchctl: options.launchctl, homeDir: options.homeDir, sleep: options.sleep
    }) : installServerService(dataDir, root, {
      program,
      launchctl: options.launchctl,
      homeDir: options.homeDir,
      sleep: options.sleep
    });
    const current = waitForStartedDaemon(root, before.running, program, options);
    const previousDaemon = oldDaemon ?? stripStartTime(before.running);
    const result = {
      status: "installed" as const,
      plist: file,
      log: paths.log,
      launchd_log: paths.launchdLog,
      program,
      data_dir: dataDir,
      state_dir: root.dir,
      previous: previousDaemon,
      current,
      workers_restarting: workers
    };
    printResult(parsed, result, () => {
      const workersNote = workers > 0
        ? ` (${workers} ${workers === 1 ? "worker" : "workers"} restarting)`
        : "";
      return previousDaemon
        ? `Installed ${file}; restarted server (${formatDaemon(previousDaemon)} -> ${formatDaemon(current)})${workersNote}.`
        : `Installed ${file}; started server (${formatDaemon(current)}).`;
    });
    return;
  }
  if (action === "migrate") {
    // launchd would restart a daemon on the old paths, so its agent goes first.
    if (readInstalledLaunchAgent(options.homeDir, true)) fail("Run `tt server install` to switch the existing launchd job and worker state together.");
    if (fs.existsSync(launchAgentPath(options.homeDir))) fail("Run `tt server uninstall` first; install again after migrating.");
    const startedAt = getCurrentProcessStartedAt();
    if (!startedAt?.trim()) fail("Can't read this process's start time, so it can't hold the server's locks.");
    const liveness = systemProcessLiveness();
    const result = migrateServerState(dataDir, { liveness,
      acquireLock: (lock) => acquireOwnerLock(lock, { pid: process.pid, process_started_at: startedAt }, liveness) });
    printResult(parsed, result, () => result.status === "migrated"
      ? `Moved the server's state to ${result.root}.${result.retired ? ` The old files are kept in ${result.retired}.` : ""}`
      : `Nothing to migrate; the server's state is in ${result.root}.`);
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
        "Server uninstall preview (nothing was stopped or removed):",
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
      () => removed ? "Uninstalled the server's user agent." : "The server's user agent was not installed.");
    return;
  }
  if (action === "logs") {
    const lines = Number(getStringOption(parsed, "lines") ?? "50");
    const text = fs.existsSync(paths.log) ? fs.readFileSync(paths.log, "utf8").trimEnd().split("\n").slice(-Math.max(1, lines)).join("\n") : "";
    printResult(parsed, { log: paths.log, lines: text ? text.split("\n") : [] }, () => text || `No log yet at ${paths.log}.`);
    return;
  }
  if (state.kind === "none" && readOnly) {
    // No server state yet: an empty answer, without creating any.
    if (action === "approvals" && parsed.positionals[1] === "show") fail("No such request.");
    const empty = { daemon: "stopped", socket_path: null, summary: workerTotals([]), workers: [], recent_requests: [] };
    printResult(parsed, action === "approvals" ? { recent_requests: [] } : empty,
      () => action === "approvals" ? "No permission requests." : "No workers.");
    return;
  }
  const actor = deriveCliIdentity(parsed).agent_id;
  const store = openStore(root.dir);
  try {
    if (action === "approvals" && parsed.positionals[1] === "show") {
      // The whole request, read-only: what the worker asked for.
      const approval = store.approval(parsed.positionals[2] ?? "");
      if (!approval) fail("No such request. Run `tt server approvals` for the recent ones.");
      printResult(parsed, { approval_id: approval.approval_id, worker_id: approval.worker_id, generation: approval.generation,
        tool: approval.tool, summary: approval.summary, status: approval.status, requested_at: approval.requested_at,
        detail_sha256: approval.detail_sha256, detail: approval.detail },
      () => [`${approval.approval_id}  ${approval.worker_id}#${approval.generation}  ${displayText(approval.tool, 80)}  ${approval.status}`,
        `sha256 ${approval.detail_sha256}`, safeDetail(approval.detail) || "(recorded before full detail was kept)"].join("\n"));
      return;
    }
    if (action === "status" || action === "approvals") {
      const status = describeStatus(store, dataDir);
      const liveness = options.liveness ?? systemProcessLiveness();
      const socketPath = resolveLiveServerSocket(paths, liveness);
      const daemon = readServerDaemonStatus(paths.lock, liveness);
      const workers: typeof status.workers = daemon === "running" ? status.workers : status.workers.map(w => {
        if (!w.generation?.turn && !w.model_silence_at) return w;
        const { model_silence_at: _silence, ...rest } = w;
        if (!rest.generation?.turn) return rest;
        const { turn: _turn, ...generation } = rest.generation;
        return { ...rest, generation };
      });
      const update = readUpdateStatus(dataDir, { liveness });
      const result = action === "approvals" ? { recent_requests: status.recent_requests }
        : { daemon, socket_path: socketPath, ...status, workers, update };
      printResult(parsed, result, () => {
        if (action === "approvals") {
          return status.recent_requests.map((a) => `${a.approval_id}  ${a.worker_id}#${a.generation}  ${a.status}  ${displayText(a.tool, 80)}: ${displayText(a.summary, 500)}`)
            .join("\n") || "No permission requests.";
        }
        const now = new Date();
        const workerLines = workers.flatMap((w) => [`${w.worker_id}  ${w.harness}  ${w.desired}${w.hold_reason ? ` (held: ${w.hold_reason})` : ""}  ` +
          `${w.generation ? `#${w.generation.generation} ${w.generation.state}` : "never started"}${w.stop_reason ? ` · ${w.stop_reason}` : ""}` +
          `${w.folder_missing ? " · folder missing" : ""}` +
          `${w.stale_reason && w.stale_reason !== "folder_missing" ? ` · stale: ${staleLabel(w.stale_reason, w.hold_boot_count)}` : w.stale ? " · stale" : ""}` +
          `${w.restart_pending ? " · restart pending" : ""}` +
          `${w.recovery ? recoveryLabel(w.recovery) : ""}` +
          `${w.generation?.turn ? ` · ${formatWorkerTurn(now, w.generation.turn)}` : ""}` +
          `${w.model_silence_at ? ` · model silent ${durationLabel(ageMs(w.model_silence_at, now.getTime()))}` : ""}` +
          `${w.auto_interrupt_stalled ? " · auto-interrupt" : ""}` +
          `${w.unrestricted ? " · unrestricted" : ""}${!w.down_room_id && !isAuthHold(w.hold_reason) && w.start_remedy ? ` · ${[w.start_error, w.start_remedy].filter(Boolean).join(" ")}` : ""}` +
          `${!w.hold_reason && w.last_turn_outcome === "error" && w.last_turn_error ? ` · last turn failed: ${formatTurnErrorLabel(w.last_turn_error)}` : ""}` +
          `${w.queued_inputs ? ` · ${waitingLabel(w.queued_inputs, w.oldest_queued_at, now)}` : ""}` +
          `${w.waiting_steers ? ` · ${w.waiting_steers} steer waiting` : ""}` +
          `${w.held_delivery ? ` · ${heldDeliveryLabel(w.held_delivery)}` : ""}` +
          `${w.uncertain_inputs ? `  ${w.uncertain_inputs} uncertain` : ""}` +
          `${w.received_unfinished_inputs ? `  ${w.received_unfinished_inputs} received, turn cut short` : ""}` +
          `${w.denied_requests ? `  ${w.denied_requests} denied` : ""}`,
          // A stale worker's choices, removal included.
          ...(w.down_room_id ? [`  ${DOWN_ROOM_WORKER_REASON}${w.can_bring_room_up ? ` Bring room up: ${downRoomRecoveryCommand(w.worker_id)}` : ""}`] :
            w.keeper && w.harness === "codex" && w.start_remedy ? (isAuthHold(w.hold_reason) ? [`  next: ${w.start_remedy}`] : []) :
            w.stale_reason && !w.pin_unavailable ? [`  next: ${staleRemedy(w.worker_id, w.stale_reason, w.hold_reason, w.desired, undefined, w.harness)}`] :
            isAuthHold(w.hold_reason) ? [`  next: ${holdRemedy(w.worker_id, w.hold_reason, w.harness)}`] : []),
          ...(w.held_delivery ? [`  next: ${heldDeliveryRemedy(w.worker_id, w.held_delivery.token)}`] : [])]);
        const lines = [
          ...(socketPath ? [`Socket: ${socketPath}`] : []),
          ...updateStatusLines(update),
          ...(status.workers.length ? [workerTotalsLine(status.summary)] : []),
          ...(workerLines.length ? workerLines : ["No workers."])
        ];
        return lines.join("\n");
      });
      return;
    }
    if (action === "add") {
      const workerId = workerArg(parsed);
      if (!WORKER_ID.test(workerId)) fail("A worker name is lowercase letters, digits, '.', '_' or '-', up to 48 characters.");
      if (store.worker(workerId)) fail(`Worker ${workerId} already exists.`);
      const name = getStringOption(parsed, "harness");
      const harness = name === "agy" ? "antigravity" : name;
      if (harness !== "claude" && harness !== "codex" && harness !== "grok" && harness !== "antigravity" && harness !== "opencode") fail("--harness must be claude, codex, grok, agy or opencode.");
      if (harness === "antigravity" && getStringOption(parsed, "model")) {
        fail("Antigravity does not accept --model at add time. Start the worker first, then switch its model with tt server model or Orrery.");
      }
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
      const autoInterruptStalled = hasOption(parsed, "auto-interrupt-stalled");
      const spec: WorkerSpec = { worker_id: workerId, harness, cwd, permissions: parsePermissions(parsed, harness),
        ...(model ? { model } : {}),
        ...(autoInterruptStalled ? { auto_interrupt_stalled: true } : {}),
        env };
      preflightWorkerExecutable(spec);
      const unrestricted = hasUnrestrictedPermissions(spec.permissions);
      if (unrestricted) await confirmCliHeadlessAccess(dataDir, hasOption(parsed, "json"));
      const row = store.addWorker(spec, actor, now());
      printResult(parsed, { status: "added", worker: row.worker_id, desired: row.desired,
        ...(autoInterruptStalled ? { auto_interrupt_stalled: true } : {}),
        ...(unrestricted ? { unrestricted: true } : {}) },
        () => `Added ${row.worker_id}; the server starts it on its next tick.` +
          (autoInterruptStalled ? " Opt-in bounded stall auto-interrupt is enabled (never auto-restarts)." : "") +
          (unrestricted ? " It auto-approves tools with your account's access." : ` ${RESTRICTED_WORKER_NOTE}`));
      return;
    }
    if (action === "pause" || action === "resume" || action === "stop") {
      const row = controlWorker(store, dataDir, action, workerArg(parsed), actor, now());
      printResult(parsed, { worker: row.worker_id, desired: row.desired, desired_version: row.desired_version,
        ...(row.cancelled_restart ? { cancelled_restart: true } : {}) },
        () => `${row.worker_id} is now ${row.desired}.` +
          (row.cancelled_restart ? ` This cancels its pending restart: no new generation starts until tt server resume ${row.worker_id}.` : ""));
      return;
    }
    if (action === "restart") {
      const row = controlWorker(store, dataDir, action, workerArg(parsed), actor, now(), hasOption(parsed, "fresh"));
      printResult(parsed, { worker: row.worker_id, desired_version: row.desired_version, fresh: hasOption(parsed, "fresh") },
        () => `${row.worker_id} restarts on the next tick${hasOption(parsed, "fresh") ? " in a new conversation" : ""}, ` +
          `within ${Math.round(TICK_INTERVAL_MS / 1000)}s. tt server status shows "restart pending" until the new generation starts.`);
      return;
    }
    if (action === "models") {
      const caps = readLiveServerCapabilities(serverPaths(root.dir).lock, options.liveness ?? systemProcessLiveness());
      const report = modelsCommand(parsed, store, () => modelEnvironment(dataDir, caps.includes("model_catalog_v1")),
        actor, isOperatorShellIdentity(deriveCliIdentity(parsed)));
      printResult(parsed, report, () => formatModels(report));
      return;
    }
    if (action === "model") {
      const workerId = workerArg(parsed);
      const row = store.worker(workerId);
      if (!row) fail(`No worker named ${workerId}.`);
      const spec = JSON.parse(row.spec_json) as WorkerSpec;
      const latest = store.latestGeneration(workerId);
      const modelSnap = buildWorkerModelSnapshot({
        worker_id: row.worker_id,
        harness: spec.harness,
        created_at: row.created_at,
        configured_model: spec.model ?? null,
        configured_effort: spec.effort ?? null,
        desired: row.desired,
        desired_version: row.desired_version,
        hold_reason: row.hold_reason,
        restart_next: row.restart_next,
        model_revision: row.model_revision ?? 0,
        model_change: parseWorkerModelChange(row.model_change_json),
        model_catalog: parseWorkerModelCatalog(row.model_catalog_json),
        generation: latest ? {
          generation: latest.generation,
          state: latest.state,
          session_id: latest.session_id,
          ended_at: latest.ended_at,
          thread_effort: latest.thread_effort,
          thread_model: latest.thread_model ?? null,
          thread_model_source: latest.thread_model_source ?? null,
          last_turn_model: latest.last_turn_model ?? null,
          last_turn_model_source: latest.last_turn_model_source ?? null
        } : null
      });
      const positionalModel = parsed.positionals[2];
      const useDefault = hasOption(parsed, "default");
      const cancelQueued = hasOption(parsed, "cancel");
      const mutateCount = (positionalModel ? 1 : 0) + (useDefault ? 1 : 0) + (cancelQueued ? 1 : 0);
      if (mutateCount > 1) fail("Choose one of <model>, --default, or --cancel.");
      if (mutateCount === 0) {
        printResult(parsed, { worker: workerId, harness: spec.harness, model: modelSnap },
          () => formatWorkerModelLines(workerId, modelSnap).join("\n"));
        return;
      }
      const modeArg = getStringOption(parsed, "mode");
      let mode: WorkerModelActionMode;
      if (cancelQueued) {
        if (modeArg) fail("--cancel cannot be combined with --mode.");
        mode = "cancel_queued";
      } else if (!modeArg || modeArg === "next-turn" || modeArg === "next_turn") {
        mode = "next_turn";
      } else if (modeArg === "restart" || modeArg === "restart_same_session") {
        mode = "restart_same_session";
      } else if (modeArg === "fresh" || modeArg === "restart_fresh") {
        mode = "restart_fresh";
      } else {
        fail("--mode must be next-turn, restart, or fresh.");
      }
      if ((mode === "restart_same_session" || mode === "restart_fresh") && !hasOption(parsed, "yes")) {
        const warning = mode === "restart_fresh"
          ? `Restarting ${workerId} into a brand-new session clears prior conversation context. Re-run with --yes to confirm.`
          : `Restarting ${workerId} gracefully keeps its conversation and queued work. Re-run with --yes to confirm.`;
        fail(warning);
      }
      const lockPath = serverPaths(root.dir).lock;
      const owner = readServerOwnerLock(lockPath);
      const requiredCap = requiredModelCapability(spec.harness);
      if (typeof owner === "object" && (options.liveness ?? systemProcessLiveness())(owner.pid, owner.process_started_at) === "alive" &&
          !(owner.capabilities ?? []).includes(requiredCap)) {
        fail(modelUpgradeMessage(spec.harness));
      }
      const fence = getStringOption(parsed, "fence") ?? modelSnap.fence!;
      const result = requestWorkerModelChange(store, {
        worker_id: workerId,
        model: cancelQueued || useDefault ? null : positionalModel!,
        mode,
        fence,
        request_id: `cli-${randomUUID()}`,
        actor,
        at: now(),
        roomCheck: (cwd) => {
          const presence = readRoomPresence(dataDir);
          if (presence.roomArchived(cwd)) throw new ProtocolError("room_archived", ARCHIVED_ROOM_WORKER_REASON);
        }
      });
      printResult(parsed, result, () => formatWorkerModelChangeResult(result));
      return;
    }
    if (action === "remove") {
      const workerId = workerArg(parsed);
      const owner = readServerOwnerLock(serverPaths(root.dir).lock);
      const liveness = options.liveness ?? systemProcessLiveness();
      const daemonRunning = owner === "missing"
        ? false
        : owner === "unknown"
          ? true
          : liveness(owner.pid, owner.process_started_at) !== "gone";
      const removed = removeStoppedWorker(store, workerStateDirectory(root), workerId, actor, now(), undefined, { daemonRunning });
      const unverified = removed.unverified_starting_generations;
      printResult(
        parsed,
        {
          status: "removed",
          worker: workerId,
          ...(unverified.length ? { unverified_starting_generations: unverified } : {})
        },
        () => unverified.length
          ? `Removed ${workerId}. Note: generation ${unverified.join(", ")} never recorded a process ID; check for any leftover process.`
          : `Removed ${workerId}.`
      );
      return;
    }
    fail(`Unknown server action ${action}.\n${SERVER_USAGE}`);
  } finally {
    store.close();
  }
}

export function formatWorkerModelLines(workerId: string, model: WorkerModelSnapshot): string[] {
  const lines: string[] = [];
  const threadText = model.thread ? `${model.thread} (${model.thread_source})` : "unknown";
  const lastTurnText = model.last_turn
    ? `${model.last_turn} (${model.last_turn_source ?? "observed"})`
    : "none observed yet";
  lines.push(`${workerId} · Thread: ${threadText} · Last turn: ${lastTurnText}`);
  if (model.configured) lines.push(`  configured: ${model.configured}`);
  else if (model.default_model) {
    lines.push(`  configured: harness default (${model.default_model}${model.default_pinned ? " · pinned" : ""})`);
  }
  if (model.change) {
    const resolved = model.change.expected_resolved_model ?? model.change.target_model ?? null;
    const pinnedSuffix = model.default_pinned && model.change.mode !== "restart_fresh" ? " · pinned" : "";
    const label = model.change.requested_model ?? (resolved ? `default (${resolved}${pinnedSuffix})` : "default");
    const statusText = model.change.status === "applied" && model.change.applied_evidence === "config_cleared"
      ? "applied (configuration cleared; thread model unknown)"
      : model.change.status;
    lines.push(`  change: ${statusText} · ${label} via ${model.change.mode}${model.change.error ? ` — ${model.change.error}` : ""}`);
  }
  if (!model.supported) {
    lines.push(`  switching: unsupported — ${model.unsupported_reason ?? "not supported"}`);
  } else if (model.choices.length > 0) {
    if (model.catalog) {
      lines.push("  catalog " + model.catalog.refresh_status + " · " + model.catalog.refresh_mode +
        " · " + model.catalog.fetched_at + (model.catalog.refresh_error ? " · " + model.catalog.refresh_error : ""));
      lines.push("  observed effort " + (model.thread_effort ?? "unknown") + " · pin " + (model.configured_effort ?? "none"));
    }
    lines.push(`  models: ${model.choices.map((m) => m.id + (m.is_default ? " (default)" : "")).join(", ")}`);
  } else {
    lines.push("  models: live catalog not yet fetched from harness");
  }
  return lines;
}

export function formatWorkerModelChangeResult(result: ReturnType<typeof requestWorkerModelChange>): string {
  if (result.mode === "cancel_queued") {
    return `${result.worker_id}: cancelled queued model change (reverted to ${result.configured_model ?? "harness default"}).`;
  }
  const resolved = result.change?.expected_resolved_model ?? result.change?.target_model ?? "resolved on start";
  const target = result.change?.requested_model ?? `default (${resolved})`;
  if (result.mode === "next_turn") {
    if (result.applies_immediately) {
      return `${result.worker_id}: switching thread to ${target} now (same session, no restart).`;
    }
    if (!result.running) {
      return `${result.worker_id}: queued ${target} for next start (keeps saved conversation).`;
    }
    return `${result.worker_id}: queued ${target} for the next turn (keeps this session, no restart).`;
  }
  if (result.mode === "restart_same_session") {
    return `${result.worker_id}: graceful restart queued to apply ${target} in the same conversation.`;
  }
  if (result.mode === "restart_fresh" && result.change?.requested_model === null && !result.change?.target_model) {
    return `${result.worker_id}: fresh restart queued to clear the model pin and use the new session's harness default.`;
  }
  return `${result.worker_id}: fresh restart queued to apply ${target} in a new conversation.`;
}
