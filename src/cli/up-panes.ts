import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { resolveDataDir } from "../config.js";
import { paneExists, type HerdrRunner, type HerdrStartRunner } from "../herdr.js";
import { createSystemStartTimeReader, isLiveMember, type StartTimeReader } from "../launch-identity.js";
import { acquireLaunchLock, readLaunchRecord, type LaunchRecord } from "../launch-record.js";
import { openPaneSession, type PaneSession } from "../pane-backend.js";
import { resolveContextPath } from "../path-resolution.js";
import { preTrustFolder, type PreTrustResult } from "../pre-trust.js";
import type { ProcessInspector } from "../process-utils.js";
import { realDirectoryPath, roomResolver, seatHarnessLabel, workerBelongsToRoom } from "../seat-census.js";
import { holdRemedy, isAuthHold } from "../server/hold-remedy.js";
import type { WorkerSpec } from "../server/adapter.js";
import { STOP_GRACE_MS, type ProcessLivenessReader } from "../server/daemon.js";
import {
  appendPaneHandoff,
  holdsSeat,
  latestPaneHandoff,
  PANE_HANDOFF_STOP_REASON,
  requestPaneHandoffStop,
  restorePaneHandoff,
  type PaneHandoffRecord
} from "../server/pane-handoff.js";
import { inspectServerState } from "../server/root.js";
import { serverPaths, systemProcessLiveness, TICK_INTERVAL_MS } from "../server/run.js";
import { readServerDaemonStatus, readServerWorkers, type ServerWorkerStatus } from "../server/snapshot.js";
import { ServerStore } from "../server/state.js";
import { openSqlite, type SqliteDatabase } from "../sqlite.js";
import type { PathRoom, RoomMember } from "../types.js";
import { DEFAULT_JOIN_TIMEOUT_MS, executeWorkspaceLaunch, type LaunchAgentOutcome } from "../workspace-launch-run.js";
import {
  LAUNCH_AGENTS,
  paneResumeSupport,
  planWorkspaceLaunch,
  type LaunchAgent,
  type LaunchCheck,
  type LaunchStep,
  type LaunchTopology,
  type WorkspaceLaunchPlan
} from "../workspace-launch.js";
import { sanitizeChatText } from "./chat-format.js";
import { deriveCliIdentity } from "./identity.js";
import { printResult, shouldUseJson } from "./output.js";
import { getStringOption, hasOption, parseWaitTimeout, type ParsedCommand } from "./parser.js";
import { selectedRoom } from "./room-selector.js";
import type { Runtime } from "./runtime.js";
import { pickDeepestRoom } from "./session.js";

// rooms up --panes: each headless worker of one room is stopped and its own
// conversation reopened in a Herdr or tmux pane, one seat per harness
// throughout. Every step is recorded in the server's audit log first
// (server/pane-handoff.ts), so a rerun inspects what happened instead of
// resuming twice or opening a second pane.

export const PANES_USAGE = "tt up --panes [DIR | --path DIR] [--in ROOM] [--new-tab | --new-workspace] [--timeout D] [--print] [--json]";

const ALLOWED_OPTIONS = new Set(["pane", "path", "in", "new-tab", "new-workspace", "timeout", "print", "json", "text", "agent", "forget"]);
/** The server notices a stop on its next tick, then gives the process its stop grace. */
export const DEFAULT_EXIT_WAIT_MS = TICK_INTERVAL_MS + STOP_GRACE_MS + 5_000;
const EXIT_POLL_MS = 250;

export interface PanesUpOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  contextPath?: string;
  topology: LaunchTopology;
  runner?: HerdrRunner;
  startRunner?: HerdrStartRunner;
  readStartTime?: StartTimeReader;
  inspector?: ProcessInspector;
  hostId?: string;
  liveness?: ProcessLivenessReader;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called with each durable step as it is taken (tests check the order). */
  onStep?: (step: string) => void;
}

export type PaneHandoffOutcome =
  | "planned" | "skipped" | "joined" | "opened" | "aborted" | "restored" | "uncertain" | "closed";

export interface PaneHandoffAgent {
  agent: LaunchAgent;
  worker_id: string | null;
  generation: number | null;
  session_id: string | null;
  mode: "resume" | "fresh" | null;
  fresh_reason?: string;
  pre_trust?: PreTrustResult;
  state: PaneHandoffOutcome;
  pane_id: string | null;
  member_id?: string;
  detail: string;
  next?: string;
}

export interface PaneHandoffResult {
  status: "preview" | "handed_off" | "partial" | "nothing_to_do" | "blocked";
  room_id: string;
  room_path: string;
  topology: LaunchTopology;
  checks: LaunchCheck[];
  agents: PaneHandoffAgent[];
  steps: Array<{ description: string; argv?: string[] }>;
  next_steps: string[];
}

/** The per-agent line for a pane whose agent did not join in time; rooms move uses it too. */
export function joinWindowLine(agent: LaunchAgent, paneId: string): string {
  const trust = agent === "opencode" ? "" : " A first-time folder trust prompt is a likely cause.";
  return `${agent} in pane ${sanitizeChatText(paneId)} did not enroll within the join window.${trust}`;
}

/** What this run does for one harness, from the worker and its latest recorded handoff step. */
type Phase = "new" | PaneHandoffRecord["state"];

interface Entry {
  agent: LaunchAgent;
  worker: ServerWorkerStatus;
  spec: WorkerSpec;
  cwd: string;
  phase: Phase;
  record: PaneHandoffRecord | null;
  mode: "resume" | "fresh";
  fresh_reason?: string;
  session_id: string | null;
  pre_trust: PreTrustResult;
  /** The recorded state this run started from; the room hears only about changes. */
  initial: Phase;
  result?: PaneHandoffAgent;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The room member the worker's own process joined as: same session and exact process. */
function isWorkerMember(member: RoomMember, worker: ServerWorkerStatus): boolean {
  const generation = worker.generation;
  if (!generation || generation.pid === null || member.harness_pid !== generation.pid) return false;
  const started = worker.generation_process_started_at?.trim();
  return !started || !member.harness_process_started_at || member.harness_process_started_at.trim() === started;
}

function liveOtherMember(members: readonly RoomMember[], agent: LaunchAgent, worker: ServerWorkerStatus): RoomMember | undefined {
  return members.find((member) => isLiveMember(member, agent) && member.process_liveness !== "gone" && !isWorkerMember(member, worker));
}

function readSpec(db: SqliteDatabase, workerId: string): WorkerSpec {
  const row = db.prepare<[string], { spec_json: string }>("SELECT spec_json FROM workers WHERE worker_id = ?").get(workerId);
  if (!row) throw new Error(`Worker ${workerId} disappeared while planning; nothing was stopped.`);
  return JSON.parse(row.spec_json) as WorkerSpec;
}

function chooseMode(agent: LaunchAgent, session: string | null): { mode: "resume" | "fresh"; fresh_reason?: string } {
  if (!session) return { mode: "fresh", fresh_reason: "the headless worker has no saved session yet" };
  const support = paneResumeSupport(agent);
  return support.verified ? { mode: "resume" } : { mode: "fresh", fresh_reason: support.reason };
}

export async function handlePanesUp(runtime: Runtime, parsed: ParsedCommand, options: PanesUpOptions): Promise<void> {
  for (const key of parsed.options.keys()) {
    if (!ALLOWED_OPTIONS.has(key)) throw new Error(`--${key} does not apply to rooms up --panes.\n${PANES_USAGE}`);
  }
  for (const key of ["path", "in", "timeout"]) {
    if (hasOption(parsed, key) && getStringOption(parsed, key) === undefined) throw new Error(`--${key} needs a value.`);
  }
  const env = options.env ?? process.env;
  const preview = hasOption(parsed, "print");
  const timeout = parseWaitTimeout(parsed);
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const now = options.now ?? Date.now;
  const liveness = options.liveness ?? systemProcessLiveness();
  const step = (text: string) => {
    options.onStep?.(text);
    if (!preview && !shouldUseJson(parsed)) process.stderr.write(`[tt up --panes] ${text}\n`);
  };
  const contextPath = options.contextPath ?? getStringOption(parsed, "path") ?? options.cwd ?? process.cwd();
  const canonical = resolveContextPath(contextPath).canonical_context_path;
  const room: PathRoom | null = selectedRoom(runtime, parsed, env, { readOnly: true }) ??
    pickDeepestRoom(runtime.commands.listRooms({ context_path: canonical, read_only: true }).rooms);
  if (!room) throw new Error(`No open room covers ${canonical}, so there are no headless workers to move.`);
  const caller = deriveCliIdentity(parsed);
  const actor = caller.agent_id;
  const dataDir = resolveDataDir({ env });
  const state = inspectServerState(dataDir, env);
  if (state.kind === "legacy" || state.kind === "migrating") {
    throw new Error(`Server state in ${state.root.dataDir} must move to ${state.root.dir} first: run tt server migrate.`);
  }
  const base: PaneHandoffResult = { status: "nothing_to_do", room_id: room.room_id, room_path: room.canonical_path,
    topology: options.topology, checks: [], agents: [], steps: [], next_steps: [] };
  if (state.kind !== "ready") {
    printPanes(parsed, { ...base, next_steps: ["This room has no headless workers. rooms up starts fresh panes."] });
    return;
  }

  const readMembers = () => runtime.commands.getRoomState({ room_id: room.room_id, read_only: true }).members;
  const panes = openPaneSession(env, { runner: options.runner, startRunner: options.startRunner, readMembers });
  const readStartTime = options.readStartTime ?? createSystemStartTimeReader();
  const database = serverPaths(state.root.dir).database;
  // The same per-room lock pane up, headless up and invite take, before anything is read.
  const unlock = preview ? () => {} : acquireLaunchLock(dataDir, room.canonical_path);
  const store = preview ? null : new ServerStore(database);
  const db = store?.db ?? openSqlite(database, { readonly: true, timeout: 1000 });
  try {
    const entries = inventory(runtime, db, room, readMembers(), base.agents, { env, homeDir: options.homeDir });
    if (entries.length === 0) {
      if (base.agents.length === 0) base.next_steps.push("This room has no running headless workers. rooms up starts fresh panes.");
      printPanes(parsed, base);
      return;
    }
    const launchRecord = () => readLaunchRecord(dataDir, room.canonical_path);
    const toOpen = (entry: Entry) => ["new", "recorded", "stop_requested", "exited"].includes(entry.phase);

    // Earlier attempts are inspected first; only what never reached a pane is planned again.
    const earlier = new Map<Entry, Inspection>();
    for (const entry of entries.filter((candidate) => candidate.phase === "pane_opening" || candidate.phase === "pane_opened")) {
      const found = inspectEarlierPane(entry, launchRecord(), panes.runner, readMembers());
      if (found.kind !== "open") earlier.set(entry, found);
    }

    // Preflight before any downtime: the pane host and every launch must check out.
    const openNow = () => entries.filter((entry) => !entry.result && !earlier.has(entry) && (toOpen(entry) || entry.phase === "pane_opening"));
    const plans = planGroups(openNow(), room, panes, options, env, readStartTime, readMembers(), launchRecord());
    base.checks = plans.flatMap((plan) => plan.checks);
    const blocked = plans.some((plan) => plan.status === "blocked");
    const exitWaitMs = timeout ?? DEFAULT_EXIT_WAIT_MS;
    if (preview || blocked) {
      const planned = openNow();
      for (const [entry, found] of earlier) {
        entry.result = outcome(entry, "planned", found.pane_id, `Earlier attempt: ${found.detail} ${INSPECTION_PLAN[found.kind]}`);
      }
      for (const entry of planned) entry.result = describePlanned(entry, blocked, exitWaitMs);
      base.agents.push(...entries.flatMap((entry) => entry.result ? [entry.result] : []));
      base.steps = blocked ? [] : previewSteps(planned, plans, exitWaitMs);
      base.status = preview && !blocked ? "preview" : "blocked";
      if (blocked) base.next_steps.push("Nothing was stopped. Fix the failed checks above, then run rooms up --panes again.");
      printPanes(parsed, base);
      if (blocked) process.exitCode = 1;
      return;
    }
    const writer = store!;
    const at = () => new Date(now()).toISOString();
    for (const [entry, found] of earlier) applyInspection(entry, found, { writer, actor, at });

    // Durable proof, then the stop, for every worker that is still running.
    for (const entry of openNow().filter((candidate) => candidate.phase === "new" || candidate.phase === "recorded")) {
      const proof: PaneHandoffRecord = entry.record ?? appendPaneHandoff(writer, entry.worker.worker_id, {
        handoff_id: randomUUID(), state: "recorded", room_id: room.room_id, room_path: room.canonical_path,
        harness: entry.agent, generation: entry.worker.generation?.generation ?? null, pid: entry.worker.generation?.pid ?? null,
        process_started_at: entry.worker.generation_process_started_at ?? null, session_id: entry.session_id,
        mode: entry.mode, ...(entry.fresh_reason ? { fresh_reason: entry.fresh_reason } : {}), at: at() }, actor);
      step(`${entry.agent}: recorded handoff ${proof.handoff_id} for ${entry.worker.worker_id}`);
      const current = writer.worker(entry.worker.worker_id);
      const stopped = current ? requestPaneHandoffStop(writer, entry.worker.worker_id, proof, current.desired_version, actor, at()) : null;
      if (!stopped) {
        appendPaneHandoff(writer, entry.worker.worker_id, { ...proof, state: "superseded", detail: "changed before the stop", at: at() }, actor);
        entry.result = outcome(entry, "skipped", null, `Headless worker ${entry.worker.worker_id} changed while planning; nothing was stopped.`,
          "Run rooms up --panes again.");
        continue;
      }
      step(`${entry.agent}: asked the server to stop ${entry.worker.worker_id} (${PANE_HANDOFF_STOP_REASON})`);
      entry.record = stopped;
      entry.phase = "stop_requested";
    }

    // The exact recorded process must read gone before any pane opens.
    await waitForExits(entries.filter((entry) => !entry.result && entry.phase === "stop_requested"), {
      store: writer, lock: serverPaths(state.root.dir).lock, liveness, sleep, now, timeoutMs: exitWaitMs,
      onExited: (entry) => {
        entry.record = appendPaneHandoff(writer, entry.worker.worker_id, { ...entry.record!, state: "exited", at: at() }, actor);
        entry.phase = "exited";
        step(`${entry.agent}: ${entry.worker.worker_id} has exited`);
      }
    });

    const opening = entries.filter((entry) => !entry.result && (entry.phase === "exited" || entry.phase === "pane_opening"));
    const membersNow = readMembers();
    for (const entry of opening) {
      const other = liveOtherMember(membersNow, entry.agent, entry.worker);
      if (other) {
        entry.record = appendPaneHandoff(writer, entry.worker.worker_id, { ...entry.record!, state: "pane_opened",
          detail: `${other.agent_id} joined before the pane opened`, at: at() }, actor);
        entry.result = outcome(entry, "uncertain", null, `${other.agent_id} is already live in this room; no pane was opened.`,
          `Check ${other.agent_id}. tt server resume ${entry.worker.worker_id} brings the headless worker back once it has gone.`);
        continue;
      }
      entry.pre_trust = preTrustFolder(entry.agent, entry.cwd, { preview: false, env, homeDir: options.homeDir, now });
      const openingAt = at();
      entry.record = appendPaneHandoff(writer, entry.worker.worker_id,
        { ...entry.record!, state: "pane_opening", opening_at: openingAt, at: openingAt }, actor);
      entry.phase = "pane_opening";
      step(`${entry.agent}: opening a pane (${entry.mode === "resume" ? `resume ${entry.session_id}` : "fresh"})`);
    }
    await openPanes(entries.filter((entry) => !entry.result && entry.phase === "pane_opening"), {
      room, panes, options, env, readStartTime, readMembers, dataDir, writer, actor, at,
      joinTimeoutMs: timeout ?? DEFAULT_JOIN_TIMEOUT_MS, sleep, now, launchRecord
    });

    for (const entry of entries) {
      if (entry.result) base.agents.push(entry.result);
      const body = entry.result && (entry.record?.state ?? "new") !== entry.initial ? eventBody(entry, entry.result) : null;
      if (body) {
        try { runtime.commands.recordPaneHandoff({ room_id: room.room_id, actor, body }); }
        catch { /* The room line is a notice; the handoff record is already durable. */ }
      }
    }
    base.next_steps.push(...base.agents.flatMap((agent) => agent.next ? [`${agent.agent}: ${agent.next}`] : []));
    const moved = base.agents.filter((agent) => agent.state === "joined" || agent.state === "opened");
    const failed = base.agents.some((agent) => ["aborted", "restored", "uncertain", "opened", "closed"].includes(agent.state));
    base.status = moved.length === 0 && !failed ? "nothing_to_do" : failed ? "partial" : "handed_off";
    if (moved.length > 0) base.next_steps.push(`Watch the room: tt chat --in ${room.room_id}`);
    printPanes(parsed, base);
    if (base.status === "partial") process.exitCode = 1;
  } finally {
    if (store) store.close();
    else db.close();
    unlock();
  }
}

/** One entry per harness that has a headless worker in the room; the rest are reported as skipped. */
/** The path of another open room where a live member uses this harness session, if any. */
function sessionInAnotherRoom(runtime: Runtime, roomId: string, session: string): string | null {
  for (const other of runtime.commands.listRooms({ read_only: true }).rooms) {
    if (other.room_id === roomId || other.state === "closed") continue;
    const members = runtime.commands.getRoomState({ room_id: other.room_id, read_only: true }).members;
    if (members.some((member) => member.process_liveness !== "gone" && member.harness_session_id === `harness:${session}`)) {
      return other.canonical_path;
    }
  }
  return null;
}

function inventory(runtime: Runtime, db: SqliteDatabase, room: PathRoom, members: RoomMember[], skipped: PaneHandoffAgent[],
  trust: { env?: NodeJS.ProcessEnv; homeDir?: string }): Entry[] {
  let workers: ServerWorkerStatus[];
  try {
    workers = readServerWorkers(db);
  } catch {
    throw new Error("Cannot read the headless workers: the server database is unreadable. See tt server status. Nothing was stopped.");
  }
  const resolveRoom = roomResolver((cwd) => runtime.commands.peekRoomForPath({ context_path: cwd }));
  const entries: Entry[] = [];
  for (const agent of LAUNCH_AGENTS) {
    const own = workers.filter((worker) => worker.harness === agent && workerBelongsToRoom(worker.cwd, room.canonical_path, resolveRoom));
    const withRecord = own.map((worker) => ({ worker, record: latestPaneHandoff(db, worker.worker_id) }));
    // Past the record, a handoff is in flight only while the worker stays stopped: an operator resume ends it.
    const inFlight = withRecord.filter(({ worker, record }) => holdsSeat(record) &&
      record!.generation === (worker.generation?.generation ?? null) && (record!.state === "recorded") === (worker.desired === "running"));
    const resumedOverPane = withRecord.find(({ worker, record }) => worker.desired === "running" &&
      (record?.state === "pane_opening" || record?.state === "pane_opened") && record.generation === (worker.generation?.generation ?? null));
    const running = withRecord.filter(({ worker }) => worker.desired === "running");
    const skip = (worker: ServerWorkerStatus | null, detail: string, next?: string) =>
      skipped.push({ agent, worker_id: worker?.worker_id ?? null, generation: worker?.generation?.generation ?? null,
        session_id: worker?.generation?.session_id ?? null, mode: null, state: "skipped", pane_id: null, detail, ...(next ? { next } : {}) });
    if (resumedOverPane && inFlight.length === 0) {
      const { worker, record } = resumedOverPane;
      skip(worker, `Headless worker ${worker.worker_id} runs again while pane ${record!.pane_id ?? "unknown"} from an earlier handoff may hold its session; nothing was touched.`,
        `Close that pane, or tt server stop ${worker.worker_id}, then run rooms up --panes again.`);
      continue;
    }
    const chosen = inFlight[0] ?? running[0];
    if (!chosen) {
      for (const { worker, record } of withRecord) {
        if (record?.state === "joined" && record.generation === (worker.generation?.generation ?? null)) {
          skip(worker, `Already moved to pane ${record.pane_id ?? "unknown"}${record.member_id ? ` as ${record.member_id}` : ""}.`);
          continue;
        }
        skip(worker, `Headless worker ${worker.worker_id} is ${worker.desired}; only running workers move.`,
          isAuthHold(worker.hold_reason)
            ? `${holdRemedy(worker.worker_id, worker.hold_reason, worker.harness)}, then run rooms up --panes again.`
            : `tt server resume ${worker.worker_id} runs it headless again first.`);
      }
      continue;
    }
    for (const { worker } of running.filter((candidate) => candidate !== chosen)) {
      skip(worker, `${seatHarnessLabel(agent)} already moves from ${chosen.worker.worker_id}; one seat per harness.`);
    }
    const { worker, record } = chosen;
    const inflight = inFlight.includes(chosen);
    // A held worker is not moved: its hold (an earlier process still alive, a failed
    // resume) has to be cleared first, or a pane would open over an unresolved state.
    if (!inflight && worker.hold_reason) {
      skip(worker, `Headless worker ${worker.worker_id} is held (${worker.hold_reason}); it was not moved.`,
        `${holdRemedy(worker.worker_id, worker.hold_reason, worker.harness)}, then run rooms up --panes again.`);
      continue;
    }
    if (inflight && record!.room_id !== room.room_id) {
      skip(worker, `Headless worker ${worker.worker_id} is moving to a pane of another room (${record!.room_path}); nothing was touched.`);
      continue;
    }
    const latestSession = worker.generation?.session_id ?? null;
    if (inflight && record!.session_id !== latestSession) {
      skip(worker, `The handoff record names session ${record!.session_id ?? "none"}, but generation ${record!.generation} has ${latestSession ?? "none"}; nothing was touched.`,
        `Check tt server status ${worker.worker_id}.`);
      continue;
    }
    const other = liveOtherMember(members, agent, worker);
    if (other && (!inflight || record!.state === "recorded")) {
      skip(worker, `${seatHarnessLabel(agent)} is already live in this room as ${other.agent_id}; headless worker ${worker.worker_id} was left running.`);
      continue;
    }
    const session = inflight ? record!.session_id : latestSession;
    // A session that a live member of another room is using is not this room's to reopen.
    const elsewhere = !inflight && session ? sessionInAnotherRoom(runtime, room.room_id, session) : null;
    if (elsewhere) {
      skip(worker, `Session ${session} of headless worker ${worker.worker_id} is live in another room (${elsewhere}); nothing was touched.`,
        `Check tt server status ${worker.worker_id}.`);
      continue;
    }
    const chosenMode = inflight ? { mode: record!.mode, fresh_reason: record!.fresh_reason } : chooseMode(agent, session);
    const spec = readSpec(db, worker.worker_id);
    const cwd = realDirectoryPath(spec.cwd);
    entries.push({ agent, worker, spec, cwd, phase: inflight ? record!.state : "new", initial: inflight ? record!.state : "new",
      record: inflight ? record : null,
      mode: chosenMode.mode, ...(chosenMode.fresh_reason ? { fresh_reason: chosenMode.fresh_reason } : {}),
      session_id: session, pre_trust: preTrustFolder(agent, cwd, { preview: true, ...trust }) });
  }
  return entries;
}

function outcome(entry: Entry, state: PaneHandoffOutcome, paneId: string | null, detail: string, next?: string,
  memberId?: string): PaneHandoffAgent {
  return {
    agent: entry.agent, worker_id: entry.worker.worker_id, generation: entry.record?.generation ?? entry.worker.generation?.generation ?? null,
    session_id: entry.session_id, mode: entry.mode, ...(entry.fresh_reason ? { fresh_reason: entry.fresh_reason } : {}),
    pre_trust: entry.pre_trust, state, pane_id: paneId, ...(memberId ? { member_id: memberId } : {}), detail, ...(next ? { next } : {})
  };
}

const INSPECTION_PLAN: Record<Inspection["kind"], string> = {
  open: "Would open the pane.",
  joined: "Would record the move as done.",
  opened: "Would leave it and report it.",
  uncertain: "Would leave the worker stopped and report it.",
  closed: "Would end the handoff and leave the worker stopped.",
  restore: "Would run the same headless worker again."
};

/** What an earlier run left for one harness, decided before anything changes. */
interface Inspection {
  kind: "open" | "joined" | "opened" | "uncertain" | "closed" | "restore";
  pane_id: string | null;
  member_id?: string;
  detail: string;
  next?: string;
}

/**
 * Reads what an earlier run left: a pane launch that may have started, or a
 * pane whose agent had not joined. Only a pane that is gone, from a launch
 * that never proved its agent ran, counts as a launch that failed.
 */
function inspectEarlierPane(entry: Entry, record: LaunchRecord | null, runner: HerdrRunner, members: RoomMember[]): Inspection {
  const handoff = entry.record!;
  const launch = record?.agents[entry.agent];
  // The launch record entry is ours when it was written at or after the pane_opening
  // step. Later handoff rows carry a later time, so that step's own time is the mark.
  const ours = launch && launch.updated_at >= (handoff.opening_at ?? handoff.at) ? launch : undefined;
  const paneId = handoff.pane_id ?? ours?.pane_id ?? null;
  // What the launch itself recorded wins; older rows fall back to the launch record.
  const ran = handoff.pane_ran ?? (ours ? ["started", "confirmed", "joined_unverified", "blocked"].includes(ours.state) : Boolean(handoff.pane_id));
  const joined = members.find((member) => isLiveMember(member, entry.agent) && member.process_liveness !== "gone" &&
    !isWorkerMember(member, entry.worker) &&
    (member.agent_id === ours?.member_id || (entry.mode === "resume" && member.harness_session_id === `harness:${entry.session_id}`)));
  if (joined) return { kind: "joined", pane_id: paneId, member_id: joined.agent_id, detail: `${joined.agent_id} rejoined from pane ${paneId ?? "unknown"}.` };
  // Nothing was submitted after the pane_opening step: open it now.
  if (entry.phase === "pane_opening" && !ours) return { kind: "open", pane_id: null, detail: "" };
  if (!paneId) {
    return { kind: "uncertain", pane_id: null,
      detail: `An earlier pane for ${entry.agent} may exist, but its ID was not recorded. Headless worker ${entry.worker.worker_id} stays stopped.`,
      next: `Find and close that pane if it is not running ${entry.agent}, then tt server resume ${entry.worker.worker_id}.` };
  }
  const exists = paneExists(runner, paneId);
  if (exists === false) {
    // An empty shell pane that closed before any start: open a new one.
    if (entry.phase === "pane_opening" && ours?.state === "pane_created") return { kind: "open", pane_id: null, detail: "" };
    return ran
      ? { kind: "closed", pane_id: paneId, detail: `Pane ${paneId} closed before ${entry.agent} rejoined. Headless worker ${entry.worker.worker_id} stays stopped.`,
        next: `tt server resume ${entry.worker.worker_id} brings it back headless.` }
      : { kind: "restore", pane_id: paneId, detail: `The earlier pane ${paneId} never ran ${entry.agent} and is gone.` };
  }
  return ran
    ? { kind: "opened", pane_id: paneId, detail: `${entry.agent} runs in pane ${paneId} but has not rejoined the room yet.`,
      next: "Answer any prompt in that pane; run rooms up --panes again to check." }
    : { kind: "uncertain", pane_id: paneId, detail: `Pane ${paneId} exists, but whether ${entry.agent} started there is not confirmed.`,
      next: `Check pane ${paneId}: if ${entry.agent} is not running there, close it and run rooms up --panes again to restore ${entry.worker.worker_id}.` };
}

/** Records what the inspection found; only a pane that is gone and never ran restores headless. */
function applyInspection(entry: Entry, found: Inspection, context: { writer: ServerStore; actor: string; at: () => string }): void {
  const save = (state: PaneHandoffRecord["state"], extra: Partial<PaneHandoffRecord> = {}) => {
    entry.record = appendPaneHandoff(context.writer, entry.worker.worker_id,
      { ...entry.record!, state, pane_id: found.pane_id, ...extra, at: context.at() }, context.actor);
  };
  if (found.kind === "restore") {
    restore(entry, context, found.pane_id, found.detail);
    return;
  }
  if (found.kind === "joined") save("joined", { member_id: found.member_id });
  else if (found.kind === "closed") save("pane_closed");
  else if (entry.phase === "pane_opening" && found.pane_id) save("pane_opened");
  const state: PaneHandoffOutcome = found.kind === "joined" ? "joined" : found.kind === "closed" ? "closed"
    : found.kind === "opened" ? "opened" : "uncertain";
  entry.result = outcome(entry, state, found.pane_id, found.detail, found.next, found.member_id);
}

function planGroups(entries: Entry[], room: PathRoom, panes: PaneSession, options: PanesUpOptions, env: NodeJS.ProcessEnv,
  readStartTime: StartTimeReader, members: RoomMember[], record: LaunchRecord | null): WorkspaceLaunchPlan[] {
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) groups.set(entry.cwd, [...(groups.get(entry.cwd) ?? []), entry]);
  return [...groups].map(([cwd, group]) => planFor(cwd, group, room, panes, options, env, readStartTime, members, record));
}

function planFor(cwd: string, group: Entry[], room: PathRoom, panes: PaneSession, options: PanesUpOptions, env: NodeJS.ProcessEnv,
  readStartTime: StartTimeReader, members: RoomMember[], record: LaunchRecord | null): WorkspaceLaunchPlan {
  // The moving workers' own memberships are not pane seats.
  const others = members.filter((member) => !group.some((entry) => isWorkerMember(member, entry.worker) && member.harness_name === entry.agent));
  const models: Partial<Record<LaunchAgent, string>> = {};
  const resume: Partial<Record<LaunchAgent, string>> = {};
  for (const entry of group) {
    if (entry.spec.model) models[entry.agent] = entry.spec.model;
    if (entry.mode === "resume" && entry.session_id) resume[entry.agent] = entry.session_id;
  }
  return planWorkspaceLaunch({
    agents: group.map((entry) => entry.agent), context_path: cwd, topology: options.topology, herdr: panes.context,
    backend: panes.backend, runner: panes.runner, room: { room_id: room.room_id, members: others }, pin_room_id: room.room_id,
    readStartTime, inspector: options.inspector, hostId: options.hostId, record, recover_stale_launches: true, skip_chat: true,
    agent_models: models, agent_resume: resume, env, homeDir: options.homeDir
  });
}

function describePlanned(entry: Entry, blocked: boolean, exitWaitMs: number): PaneHandoffAgent {
  const how = entry.mode === "resume" ? `resume session ${entry.session_id}` : `fresh session (${entry.fresh_reason})`;
  const stop = entry.phase === "new" || entry.phase === "recorded"
    ? `stop headless worker ${entry.worker.worker_id}${entry.worker.generation?.pid ? ` (pid ${entry.worker.generation.pid})` : ""}, wait up to ${Math.round(exitWaitMs / 1000)}s for it to exit, then `
    : entry.phase === "stop_requested" ? `wait for stopped worker ${entry.worker.worker_id} to exit, then ` : "";
  const detail = blocked ? `blocked — nothing will be stopped until the failed checks pass (${how})` : `${stop}open a pane: ${how}`;
  return outcome(entry, blocked ? "skipped" : "planned", null, detail);
}

function previewSteps(entries: Entry[], plans: WorkspaceLaunchPlan[], exitWaitMs: number): PaneHandoffResult["steps"] {
  const steps: PaneHandoffResult["steps"] = [];
  for (const entry of entries) {
    if (entry.phase === "new" || entry.phase === "recorded") {
      steps.push({ description: `Record the handoff of ${entry.worker.worker_id} (generation ${entry.worker.generation?.generation ?? "none"}, session ${entry.session_id ?? "none"}), then stop it with reason ${PANE_HANDOFF_STOP_REASON}.` });
    }
    if (entry.phase !== "exited" && entry.phase !== "pane_opening") {
      steps.push({ description: `Wait up to ${Math.round(exitWaitMs / 1000)}s until ${entry.worker.worker_id}'s process${entry.worker.generation?.pid ? ` ${entry.worker.generation.pid}` : ""} is gone.` });
    }
    steps.push({ description: `Pre-trust ${entry.cwd} for ${entry.agent}: ${entry.pre_trust.status.replace(/_/g, " ")}. ${entry.pre_trust.detail}` });
  }
  for (const plan of plans) {
    for (const launch of plan.steps.filter((candidate: LaunchStep) => candidate.kind !== "focus" || plan.topology !== "here")) {
      steps.push({ description: launch.description, argv: launch.argv });
    }
  }
  return steps;
}

async function waitForExits(entries: Entry[], context: { store: ServerStore; lock: string; liveness: ProcessLivenessReader;
  sleep: (ms: number) => Promise<void>; now: () => number; timeoutMs: number; onExited: (entry: Entry) => void }): Promise<void> {
  const deadline = context.now() + context.timeoutMs;
  let pending = [...entries];
  const reading = new Map<Entry, string>();
  for (;;) {
    const daemon = readServerDaemonStatus(context.lock, context.liveness);
    pending = pending.filter((entry) => {
      const record = entry.record!;
      const latest = context.store.latestGeneration(entry.worker.worker_id);
      if ((latest?.generation ?? null) !== record.generation) {
        reading.set(entry, `generation ${latest?.generation} started after the stop`);
        return true;
      }
      if (latest && latest.pid === null && !latest.ended_at) {
        reading.set(entry, "a start with no recorded process");
        return true;
      }
      if (record.pid !== null) {
        const state = record.process_started_at?.trim() ? context.liveness(record.pid, record.process_started_at) : "unknown";
        if (state !== "gone") {
          reading.set(entry, `process ${record.pid} reads ${state}`);
          return true;
        }
      }
      // The server ends the row once it has finished with the process.
      if (latest && !latest.ended_at && daemon === "running") {
        reading.set(entry, "the server has not recorded the exit yet");
        return true;
      }
      context.onExited(entry);
      return false;
    });
    if (pending.length === 0 || context.now() >= deadline) break;
    await context.sleep(Math.min(EXIT_POLL_MS, Math.max(0, deadline - context.now())));
  }
  const seconds = Math.round(context.timeoutMs / 1000);
  for (const entry of pending) {
    entry.result = outcome(entry, "aborted", null,
      `Headless worker ${entry.worker.worker_id} did not exit within ${seconds}s (${reading.get(entry) ?? "unknown"}). No pane was opened.`,
      `Run rooms up --panes again once it has exited, or tt server resume ${entry.worker.worker_id} to keep it headless.`);
  }
}

async function openPanes(entries: Entry[], context: { room: PathRoom; panes: PaneSession; options: PanesUpOptions;
  env: NodeJS.ProcessEnv; readStartTime: StartTimeReader; readMembers: () => RoomMember[]; dataDir: string; writer: ServerStore;
  actor: string; at: () => string; joinTimeoutMs: number; sleep: (ms: number) => Promise<void>; now: () => number;
  launchRecord: () => LaunchRecord | null }): Promise<void> {
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) groups.set(entry.cwd, [...(groups.get(entry.cwd) ?? []), entry]);
  for (const [cwd, group] of groups) {
    const record = context.launchRecord() ?? { canonical_path: context.room.canonical_path, chat_pane_id: null, agents: {},
      updated_at: new Date(context.now()).toISOString() };
    const plan = planFor(cwd, group, context.room, context.panes, context.options, context.env, context.readStartTime,
      context.readMembers(), record);
    if (plan.status === "blocked") {
      // Nothing was submitted, so the same workers run headless again.
      for (const entry of group) {
        const failures = plan.checks.filter((check) => check.status === "failed").map((check) => check.detail).join(" ");
        restore(entry, context, null, `The pane launch was blocked after the stop: ${failures}`);
      }
      continue;
    }
    const result = await executeWorkspaceLaunch(plan, {
      runner: context.panes.runner, startRunner: context.panes.startRunner, readStartTime: context.readStartTime,
      inspector: context.options.inspector, hostId: context.options.hostId, readMembers: () => context.readMembers(),
      dataDir: context.dataDir, record, joinTimeoutMs: context.joinTimeoutMs, sleep: context.sleep, now: context.now
    });
    for (const entry of group) {
      const launched = result.agents.find((agent) => agent.agent === entry.agent);
      settleLaunch(entry, launched, context);
    }
  }
}

function settleLaunch(entry: Entry, launched: LaunchAgentOutcome | undefined, context: { panes: PaneSession; writer: ServerStore;
  actor: string; at: () => string }): void {
  const paneId = launched?.pane_id ?? null;
  const save = (state: PaneHandoffRecord["state"], extra: Partial<PaneHandoffRecord> = {}) => {
    entry.record = appendPaneHandoff(context.writer, entry.worker.worker_id,
      { ...entry.record!, state, pane_id: paneId, ...extra, at: context.at() }, context.actor);
  };
  // A member that matches the pane by session and pid has rejoined, also when its
  // join recorded no process start time and so cannot be verified further.
  if (launched?.state === "confirmed" || launched?.state === "joined_unverified") {
    const unverified = launched.state === "joined_unverified" ? " Its join recorded no process start time, so it is not verified." : "";
    save("joined", { member_id: launched.member_id, pane_ran: true });
    entry.result = outcome(entry, "joined", paneId, `${launched.member_id} rejoined from pane ${paneId}.${unverified}`, undefined, launched.member_id);
    return;
  }
  if (launched?.state === "started" || launched?.state === "blocked") {
    save("pane_opened", { pane_ran: true });
    const why = launched.state === "blocked" ? `${entry.agent} in pane ${paneId} is waiting on a dialog.` : joinWindowLine(entry.agent, paneId!);
    entry.result = outcome(entry, "opened", paneId, why, "Answer any prompt in that pane; run rooms up --panes again to check its join.");
    return;
  }
  // A failed start in a pane that still exists may have reached the shell: never restore over it.
  const gone = paneId === null || paneExists(context.panes.runner, paneId) === false;
  if (gone && launched && launched.state !== "ambiguous") {
    restore(entry, context, paneId, launched.detail || "The pane could not be opened.");
    return;
  }
  save("pane_opened", { detail: launched?.detail, pane_ran: false });
  entry.result = outcome(entry, "uncertain", paneId,
    `The pane launch for ${entry.agent} is unconfirmed${paneId ? ` in pane ${paneId}` : ""}: ${launched?.detail ?? "no outcome"}. Headless worker ${entry.worker.worker_id} stays stopped.`,
    paneId ? `Check pane ${paneId}: if ${entry.agent} is not running there, close it and run rooms up --panes again to restore ${entry.worker.worker_id}.`
      : `Look for an unrecorded ${entry.agent} pane; if there is none, tt server resume ${entry.worker.worker_id}.`);
}

function restore(entry: Entry, context: { writer: ServerStore; actor: string; at: () => string }, paneId: string | null, why: string): void {
  const restored = restorePaneHandoff(context.writer, entry.worker.worker_id, entry.record!, context.actor, context.at(), why);
  if (restored) {
    entry.record = restored;
    entry.result = outcome(entry, "restored", paneId, `${why} Headless worker ${entry.worker.worker_id} runs again with the same session.`);
    return;
  }
  entry.result = outcome(entry, "uncertain", paneId, `${why} Headless worker ${entry.worker.worker_id} changed since the stop, so it was not restarted.`,
    `tt server status ${entry.worker.worker_id}`);
}

function eventBody(entry: Entry, result: PaneHandoffAgent): string | null {
  const label = seatHarnessLabel(entry.agent);
  const worker = entry.worker.worker_id;
  const session = entry.mode === "resume" ? "same session" : `fresh session: ${entry.fresh_reason}`;
  switch (result.state) {
    case "joined": return `${label} moved from headless worker ${worker} to pane ${result.pane_id} (${session})`;
    case "opened": return `${label} moved from headless worker ${worker} to pane ${result.pane_id} (${session}); not rejoined yet`;
    case "restored": return `${label} stayed headless: the pane did not open, so worker ${worker} runs again`;
    case "aborted": return `${label} did not move: headless worker ${worker} has not exited, and no pane was opened`;
    case "uncertain": return `${label} needs a check: headless worker ${worker} is stopped and pane ${result.pane_id ?? "unknown"} is unconfirmed`;
    case "closed": return `${label}: pane ${result.pane_id} closed before it rejoined; headless worker ${worker} stays stopped`;
    default: return null;
  }
}

function printPanes(parsed: ParsedCommand, result: PaneHandoffResult): void {
  printResult(parsed, result, () => renderPanes(result));
}

export function renderPanes(result: PaneHandoffResult): string {
  const heading = result.status === "preview" ? "Pane handoff preview" : "Pane handoff";
  const lines = [`${heading} for ${result.room_path} (${result.topology}) — ${result.status}`];
  const shown = result.checks.filter((check) => check.status !== "ok" || result.status === "preview" || result.status === "blocked");
  if (shown.length > 0) {
    lines.push("", "Checks:");
    for (const check of shown) {
      lines.push(`  ${check.status.padEnd(9)} ${check.name}: ${check.detail}${check.remedy ? ` (fix: ${check.remedy})` : ""}`);
    }
  }
  if (result.agents.length > 0) {
    lines.push("", "Agents:");
    for (const agent of result.agents) {
      const from = agent.worker_id ? ` [${agent.worker_id}]` : "";
      const mode = agent.mode === "fresh" && agent.state !== "planned" && agent.state !== "skipped"
        ? ` — fresh: ${agent.fresh_reason}` : "";
      lines.push(`  ${agent.agent}${from}: ${agent.state}${agent.pane_id ? ` (${agent.pane_id})` : ""} — ${agent.detail}${mode}`);
      // A trust mark written for this pane, or one that failed: say which config and how to undo it.
      const trust = agent.pre_trust;
      if (trust && (trust.status === "marked" || trust.status === "failed")) {
        lines.push(`    folder trust: ${trust.status} — ${trust.detail}${trust.undo ? ` Undo: ${trust.undo}` : ""}`);
      }
    }
  }
  if (result.steps.length > 0) {
    lines.push("", "Steps (nothing has been run):");
    result.steps.forEach((item, index) => {
      lines.push(`  ${index + 1}. ${item.description}`);
      if (item.argv) lines.push(`     ${item.argv.map(shellQuote).join(" ")}`);
    });
  }
  if (result.next_steps.length > 0) lines.push("", "Next:", ...result.next_steps.map((item) => `  - ${item}`));
  return lines.join("\n");
}
