import type { ApprovalPrompter } from "../keeper-approval.js";
import { approveKeeperAfterLaunch } from "./keeper-approval.js";
import { resolveDataDir } from "../config.js";
import {
  ensureFolderTrust,
  renderFolderTrustPreviewLines,
  renderFolderTrustSummaryLines,
  type FolderTrustOptions
} from "../folder-trust.js";
import type { HerdrRunner, HerdrStartRunner } from "../herdr.js";
import { createSystemStartTimeReader, type StartTimeReader } from "../launch-identity.js";
import { acquireLaunchLock, readLaunchRecord, type LaunchRecord } from "../launch-record.js";
import { openPaneSession } from "../pane-backend.js";
import { chatTerminalCapable, handleChatCommand } from "./chat.js";
import { resolveContextPath } from "../path-resolution.js";
import { findOccupiedSeat, readSeatRoster, roomResolver, type RoomResolver, type SeatOccupant } from "../seat-census.js";
import type { ServerWorkerStatus } from "../server/snapshot.js";
import {
  CHAT_HANDOVER_MS,
  DEFAULT_JOIN_TIMEOUT_MS,
  executeWorkspaceLaunch,
  LaunchStatusFeed,
  type WorkspaceLaunchResult
} from "../workspace-launch-run.js";
import {
  LAUNCH_AGENTS,
  parseLaunchAgents,
  installedLaunchAgents,
  launchUnavailableReason,
  planWorkspaceLaunch,
  type LaunchAgent,
  type LaunchTopology,
  type WorkspaceLaunchPlan
} from "../workspace-launch.js";
import {
  DEFAULT_AGENT_PAIR,
  launchDefaultsPath,
  readLaunchDefaults,
  resolveAgentChoice,
  saveAgentChoice,
  savedAgents,
  type AgentChoiceSource
} from "../launch-defaults.js";
import { AgentPicker, runAgentPicker, type PickerScope } from "./agent-picker.js";
import { deriveCliIdentity, isKnownHarnessCliEnv } from "./identity.js";
import { printResult, shouldUseJson } from "./output.js";
import { getStringOption, hasOption, parseCommand, parseWaitTimeout, type ParsedCommand } from "./parser.js";
import type { Runtime } from "./runtime.js";
import { RoomSelectorError, roomShortName, selectedRoom } from "./room-selector.js";
import { pickDeepestRoom } from "./session.js";
import { ProtocolError } from "../errors.js";
import { LITERAL_GLOB_PATTERN } from "../room-sets.js";
import { handleSetUp, resolveCliTargetOrSet } from "./room-sets.js";
import { handleHeadlessUp, type HeadlessUpOptions } from "./up-headless.js";
import { handlePanesUp, PANES_USAGE, type PanesUpOptions } from "./up-panes.js";

export const UP_USAGE = [
  "tt up [--agents claude,codex,grok,agy,opencode [--save [--room]] | --choose] [--path DIR] [--in ROOM] [--new-tab | --new-workspace] [--print] [--timeout 120s] [--json]",
  "tt up [DIR] [--agents ...] [--in ROOM] [--new-tab | --new-workspace] [--print] [--timeout 120s] [--json]",
  "tt up --headless [DIR] [--path DIR] [--agents claude,codex,grok,agy] [--prefix NAME] [--restricted] [--print] [--json]",
  PANES_USAGE,
  "tt up <DIR...> --save <SET> [--agents ...] [--restricted] [--print] [--json]",
  "tt up <SET> | --set <SET> [--agents ...] [--restricted] [--print] [--json]"
].join("\n");

export type AgentPickerPrompt = (picker: AgentPicker, roomName: string) =>
  Promise<{ agents: LaunchAgent[]; scope: PickerScope } | null>;

export interface UpCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  runner?: HerdrRunner;
  startRunner?: HerdrStartRunner;
  readStartTime?: StartTimeReader;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  homeDir?: string;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  /** A move retry still needs to verify its individually submitted panes. */
  recoverStaleLaunches?: boolean;
  onPreview?: (plan: WorkspaceLaunchPlan) => void;
  onResult?: (result: WorkspaceLaunchResult) => void;
  startLocalChat?: (
    runtime: Runtime,
    contextPath: string,
    roomId: string,
    launch?: { settled: Promise<unknown>; updates: LaunchStatusFeed }
  ) => Promise<void>;
  pickAgents?: AgentPickerPrompt;
  headless?: HeadlessUpOptions;
  approvalPrompter?: ApprovalPrompter;
  /** rooms up --panes: liveness, pre-step hooks and the inspector for the handoff. */
  panes?: Partial<PanesUpOptions>;
}

const SET_PANES_REFUSED = "rooms up --panes moves one room at a time; saved sets are not supported. Run it in each room with --path DIR.";

const pickAgentsInTerminal: AgentPickerPrompt = (picker, roomName) =>
  runAgentPicker(picker, roomName, { input: process.stdin, output: process.stdout, env: process.env });

function describeChoice(source: AgentChoiceSource, dataDir: string): string {
  if (source === "flag") return "--agents";
  if (source === "pair") return "default pair; tt up --choose saves another";
  return `${source === "room" ? "saved for this room" : "saved default"}, ${launchDefaultsPath(dataDir)}`;
}

export async function handleUpCommand(
  runtime: Runtime,
  parsed: ParsedCommand,
  options: UpCommandOptions = {}
): Promise<void> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const headlessOptions: HeadlessUpOptions = {
    env,
    homeDir: options.homeDir,
    approvalPrompter: options.approvalPrompter,
    ...options.headless
  };

  const panesMode = hasOption(parsed, "pane");
  if (panesMode && hasOption(parsed, "headless")) throw new Error("--panes and --headless are mutually exclusive.");
  if (panesMode && (hasOption(parsed, "set") || hasOption(parsed, "save") || parsed.positionals.length > 1)) {
    throw new ProtocolError("invalid_input", SET_PANES_REFUSED);
  }

  // Explicit saved-set target: `rooms up --set <name>`.
  if (hasOption(parsed, "set")) {
    const setName = getStringOption(parsed, "set");
    if (!setName) throw new Error("--set needs a saved set name.");
    if (parsed.positionals.length > 0 || hasOption(parsed, "path") || hasOption(parsed, "save")) {
      throw new Error("Use --set <name> alone to launch a saved set; use <dirs...> --save <name> to define or update one.");
    }
    const target = resolveCliTargetOrSet(runtime, setName, { cwd, homeDir: options.homeDir, forceSet: true });
    if (target.kind !== "set") throw new Error(`No saved set named "${setName}".`);
    await handleSetUp(runtime, parsed, { set: target.set, cwd }, headlessOptions);
    return;
  }

  let resolvedDirArg: string | undefined;
  const saveRaw = parsed.options.get("save");
  if (parsed.positionals.length > 0) {
    if (hasOption(parsed, "path")) {
      throw new Error("Pass target directories as arguments or with --path, not both.");
    }
    if (saveRaw === true) {
      throw new ProtocolError("invalid_input", "--save requires a set name when directories are given, e.g. rooms up <dirs...> --save <name>.");
    }
    const saveSetName = typeof saveRaw === "string" ? saveRaw : undefined;
    const hasLiteralGlob = parsed.positionals.some((arg) => LITERAL_GLOB_PATTERN.test(arg));
    const preview = hasOption(parsed, "print");
    if ((parsed.positionals.length > 1 || hasLiteralGlob) && saveSetName === undefined && !preview) {
      throw new ProtocolError(
        "invalid_input",
        "Starting multiple directories or a glob requires --save <name> or --print so rooms are not created unseen."
      );
    }
    if (saveSetName !== undefined || parsed.positionals.length > 1 || hasLiteralGlob) {
      await handleSetUp(runtime, parsed, { rawDirs: parsed.positionals, saveSetName, cwd }, headlessOptions);
      return;
    }
    const target = resolveCliTargetOrSet(runtime, parsed.positionals[0], { cwd, homeDir: options.homeDir, readOnly: panesMode });
    if (target.kind === "set" && panesMode) throw new ProtocolError("invalid_input", SET_PANES_REFUSED);
    if (target.kind === "set") {
      await handleSetUp(runtime, parsed, { set: target.set, cwd }, headlessOptions);
      return;
    }
    if (target.kind === "path") {
      resolvedDirArg = target.path;
    }
  } else if (typeof saveRaw === "string") {
    const pathOption = getStringOption(parsed, "path");
    if (!pathOption) {
      throw new ProtocolError("invalid_input", "Provide at least one directory before --save <name>, e.g. rooms up <dir1> <dir2> --save <name>.");
    }
    await handleSetUp(runtime, parsed, { rawDirs: [pathOption], saveSetName: saveRaw, cwd }, headlessOptions);
    return;
  }

  // Headless workers of this room reopened in panes, each in its own session.
  if (panesMode) {
    await handlePanesUp(runtime, parsed, {
      env, cwd, homeDir: options.homeDir, contextPath: resolvedDirArg, topology: parseTopology(parsed),
      runner: options.runner, startRunner: options.startRunner, readStartTime: options.readStartTime,
      sleep: options.sleep, now: options.now, ...options.panes
    });
    return;
  }

  // Supervised workers have no panes, chat or launch record: a separate path.
  if (hasOption(parsed, "headless")) {
    const effectiveParsed = resolvedDirArg
      ? { ...parsed, positionals: [resolvedDirArg] }
      : parsed;
    await handleHeadlessUp(runtime, effectiveParsed, headlessOptions);
    return;
  }
  if (hasOption(parsed, "prefix") || hasOption(parsed, "restricted")) {
    throw new Error("--prefix and --restricted apply to headless workers: add --headless.");
  }
  const requestedAgents = getStringOption(parsed, "agents");
  const requested = requestedAgents === undefined ? undefined : parseLaunchAgents(requestedAgents);
  const choose = hasOption(parsed, "choose");
  const save = hasOption(parsed, "save");
  const json = hasOption(parsed, "json");
  if (choose && requested) throw new Error("--choose and --agents are mutually exclusive.");
  if (save && !requested) throw new Error("--save stores the agents named with --agents, e.g. tt up --agents claude,codex --save.");
  if (hasOption(parsed, "room") && !save) throw new Error("--room only applies with --save.");
  if ((choose || save) && hasOption(parsed, "print")) throw new Error("--print changes nothing; drop --choose or --save.");
  const topology = parseTopology(parsed);
  const explicitTimeoutMs = parseWaitTimeout(parsed);
  const joinTimeoutMs = explicitTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
  const contextPath = resolvedDirArg ?? getStringOption(parsed, "path") ?? cwd;
  const resolved = resolveContextPath(contextPath);
  const canonicalPath = resolved.canonical_context_path;
  const preview = hasOption(parsed, "print");
  // Panes start in the caller's directory; the room is chosen separately and
  // pinned by id, so a linked worktree or a subdirectory launches into the
  // room an ordinary join from here would use (or the one named with --in).
  let pinnedRoom: ReturnType<typeof selectedRoom> = null;
  let ignoredPin = false;
  try {
    pinnedRoom = selectedRoom(runtime, parsed, env);
  } catch (error) {
    // A closed/deleted room pin is inherited by panes from an earlier launch.
    // Only that missing inherited selection may recover via the current path.
    if (getStringOption(parsed, "in") !== undefined ||
        !(error instanceof RoomSelectorError) || error.reason !== "not_found") throw error;
    ignoredPin = true;
  }
  const pinWarning = {
    name: "inherited room pin", status: "uncertain" as const,
    detail: "Ignored TT_ROOM because it names no open room; using the launch directory.",
    remedy: "Clear TT_ROOM in this pane before using other room commands."
  };
  const resolvedRoom = pinnedRoom ??
    pickDeepestRoom(runtime.commands.listRooms({ context_path: canonicalPath, include_archived: true }).rooms);
  // Lock and record follow the room, not the cwd, so two worktrees launching
  // into one room serialize. A room opened below keeps this same path.
  const roomKey = resolvedRoom?.canonical_path ?? resolved.room_path;
  const dataDir = resolveDataDir({ env });
  const caller = deriveCliIdentity(parsed);
  const actor = caller.agent_id;
  if (!preview && (resolvedRoom?.lifecycle || resolvedRoom?.archived_at)) {
    const unlock = acquireLaunchLock(dataDir, roomKey);
    try { runtime.commands.activateRoom(resolvedRoom.room_id, actor, caller.process_metadata); }
    finally { unlock(); }
  }
  if (hasOption(parsed, "forget") && !shouldUseJson(parsed)) {
    process.stderr.write("[tt up] --forget is deprecated; launch records no longer block rooms up.\n");
  }
  // One gate for "a person is at this terminal", shared with attaching chat. A
  // harness marker withholds the automatic picker, since a prompt would hang
  // an agent's tool call, but never an explicit --choose.
  const terminal = chatTerminalCapable({ isTTY: options.stdinIsTTY ?? process.stdin.isTTY },
    { isTTY: options.stdoutIsTTY ?? process.stdout.isTTY }, env) && !json;
  const harnessShell = isKnownHarnessCliEnv(env, env === process.env ? undefined : { inspect: () => null });
  if (choose && !terminal) throw new Error("--choose needs an interactive terminal; use tt up --agents claude,codex --save instead.");
  const launchable = installedLaunchAgents(env, options.homeDir, true);
  const defaults = requested ? {} : readLaunchDefaults(dataDir);
  if (save) saveAgentChoice(dataDir, requested!, roomKey, hasOption(parsed, "room") ? "room" : "every");
  let choice = resolveAgentChoice({ requested, defaults, roomKey, launchable });
  const worthAsking = launchable.length > 1 || launchable.some((agent) => !DEFAULT_AGENT_PAIR.includes(agent));
  const unsaved = !requested && savedAgents(defaults, roomKey) === null;
  // A saved agent that can no longer start asks again too, rather than
  // quietly launching whoever is left.
  const ask = (unsaved && worthAsking) || choice.unavailable.length > 0;
  if (choose || (ask && terminal && !harnessShell && !hasOption(parsed, "print"))) {
    const rows = LAUNCH_AGENTS.map((agent) => ({
      agent,
      unavailable: choice.unavailable.includes(agent) ? "saved but not installed"
        : launchUnavailableReason(agent, env, options.homeDir) ?? undefined
    }));
    const picked = await (options.pickAgents ?? pickAgentsInTerminal)(
      new AgentPicker(rows, choice.agents, choice.source === "room" ? "room" : "every"), roomShortName({ canonical_path: roomKey }));
    if (!picked) {
      process.stderr.write("[tt up] Cancelled; nothing was launched or saved.\n");
      process.exitCode = 130;
      return;
    }
    saveAgentChoice(dataDir, picked.agents, roomKey, picked.scope);
    process.stderr.write(`[tt up] Saved ${picked.agents.join(", ")} for ${picked.scope === "room" ? "this room" : "every room"}. Change it with tt up --choose.\n`);
    choice = { agents: picked.agents, source: picked.scope === "room" ? "room" : "default", unavailable: [] };
  } else if (ask && terminal && harnessShell && !hasOption(parsed, "print")) {
    process.stderr.write("[tt up] Not asking which agents to start: this shell looks like an agent's (tt whoami --explain shows why). Run tt up --choose to pick.\n");
  }
  const agents = choice.agents;
  if (agents.length === 0) {
    throw new Error(choice.source === "pair"
      ? "Neither Claude nor Codex has an executable on PATH and an installed Talking Stick skill. Install one, or name agents with --agents."
      : `None of the saved agents (${choice.unavailable.join(", ")}) can start here. Run tt up --choose, or tt up --agents claude,codex --save.`);
  }
  // tmux reports agents by matching panes against this room's members.
  let membersRoomId: string | null = resolvedRoom?.room_id ?? null;
  const panes = openPaneSession(env, {
    runner: options.runner,
    startRunner: options.startRunner,
    readMembers: () => roomWithMembers(runtime, parsed, membersRoomId)?.members ?? []
  });
  const runner = panes.runner;
  const readStartTime = options.readStartTime ?? createSystemStartTimeReader();

  // A preview takes no lock; a launch plans under the lock so a concurrent
  // launcher cannot act on the same stale view of the room and record.
  const release = preview ? () => {} : acquireLaunchLock(dataDir, roomKey);
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    release();
  };
  let localChatRoomId: string | null = null;
  let chatStartedEarly = false;
  let completed: { plan: WorkspaceLaunchPlan; result: WorkspaceLaunchResult; roomId: string | null } | undefined;
  try {
    let record: LaunchRecord | null = null;
    let recordWarning: string | undefined;
    try {
      const saved = readLaunchRecord(dataDir, roomKey);
      if (saved && (!saved.agents || typeof saved.agents !== "object" || Array.isArray(saved.agents))) {
        throw new Error("Invalid launch record");
      }
      record = saved;
    } catch { recordWarning = "The previous launch record could not be read. Planning from live room membership."; }
    const planFor = (roomId: string | null) => {
      membersRoomId = roomId;
      // Read under the lock for a launch; a roster that cannot be read starts nothing.
      const roster = readSeatRoster(dataDir, env);
      const resolveRoom = roomResolver((cwd) => runtime.commands.peekRoomForPath({ context_path: cwd }));
      const plan = planWorkspaceLaunch({
        occupied_seats: roster.kind === "known" ? workerSeats(agents, roomKey, roster.workers, resolveRoom) : {},
        preflight_checks: roster.kind === "known" ? [] : [{ name: "headless workers", status: "failed", detail: roster.detail, remedy: roster.remedy }],
        agents,
        context_path: contextPath,
        topology,
        herdr: panes.context,
        backend: panes.backend,
        runner,
        room: roomWithMembers(runtime, parsed, roomId),
        pin_room_id: roomId,
        readStartTime,
        record,
        recover_stale_launches: options.recoverStaleLaunches !== false,
        env,
        homeDir: options.homeDir
      });
      if (ignoredPin) plan.checks.push(pinWarning);
      if (recordWarning) plan.checks.push({ name: "launch record", status: "uncertain", detail: recordWarning });
      plan.checks.push({ name: "agent choice", status: "ok", detail: `${agents.join(", ")} (${describeChoice(choice.source, dataDir)})` });
      if (choice.unavailable.length > 0) {
        plan.checks.push({ name: "saved agents", status: "uncertain",
          detail: `${choice.unavailable.join(", ")} ${choice.unavailable.length === 1 ? "is" : "are"} saved but cannot start here.`,
          remedy: "tt up --choose" });
      }
      if (requestedAgents === undefined) {
        const optional = launchable.filter((agent) => !agents.includes(agent));
        if (optional.length > 0) {
          plan.checks.push({ name: "other launchers", status: "uncertain", detail: `${optional.join(", ")} ${optional.length === 1 ? "is" : "are"} installed but not chosen; tt up --choose or --agents adds them.` });
        }
      }
      return plan;
    };
    let targetRoomId = resolvedRoom?.room_id ??
      (!preview ? pickDeepestRoom(runtime.commands.listRooms({ context_path: canonicalPath, read_only: true, include_archived: true }).rooms)?.room_id ?? null : null);
    if (!preview && targetRoomId) {
      const current = runtime.commands.listRooms({ read_only: true, include_archived: true }).rooms.find(room => room.room_id === targetRoomId);
      if (current?.lifecycle || current?.archived_at) runtime.commands.activateRoom(targetRoomId, actor, caller.process_metadata);
    }
    let plan = planFor(targetRoomId);
    // A room that does not exist yet is opened only under the lock, after the
    // plan passes preflight, so a blocked launch never leaves an empty room.
    if (!preview && !targetRoomId && plan.status === "ready") {
      targetRoomId = runtime.commands.openRoom({ context_path: canonicalPath }).room_id;
      plan = planFor(targetRoomId);
    }
    if (preview) {
      if (options.onPreview) options.onPreview(plan);
      else {
        printResult(parsed, plan, () => renderPlan(plan, { env, homeDir: options.homeDir }));
        if (plan.status !== "ready") process.exitCode = 1;
      }
      return;
    }
    if (ignoredPin && !shouldUseJson(parsed)) {
      process.stderr.write(`[tt up] ${pinWarning.detail} ${pinWarning.remedy}\n`);
    }
    const skipped = choice.unavailable.length > 0
      ? `Skipped ${choice.unavailable.join(", ")}: saved but cannot start here. Run tt up --choose to change the saved agents.`
      : null;
    if (skipped && !shouldUseJson(parsed)) process.stderr.write(`[tt up] ${skipped}\n`);
    const launchNotices = [
      ...(recordWarning ? [recordWarning] : []),
      ...plan.checks.filter(check => check.name === "leftover pane").map(check => check.detail)
    ];
    if (!shouldUseJson(parsed)) for (const notice of launchNotices) process.stderr.write(`[tt up] ${notice}\n`);
    const agentsToLaunch = plan.status === "blocked"
      ? []
      : plan.agents.filter((agent) => agent.action === "launch").map((agent) => agent.agent);
    const folderTrust = agentsToLaunch.length > 0
      ? ensureFolderTrust(agentsToLaunch, plan.canonical_path, { env, homeDir: options.homeDir, now: options.now })
      : [];
    const startupAbort = new AbortController();
    const cancelStartup = () => startupAbort.abort();
    process.once("SIGINT", cancelStartup);
    process.once("SIGTERM", cancelStartup);
    // The calling pane becomes chat once the room and panes exist. Agent start
    // calls keep running, and the launch lock stays until they settle.
    const handsOverToChat = plan.topology === "here" && plan.chat.action === "launch" &&
      terminal && !harnessShell && explicitTimeoutMs === undefined;
    const stopStartupSignals = () => {
      process.off("SIGINT", cancelStartup);
      process.off("SIGTERM", cancelStartup);
    };
    let result: WorkspaceLaunchResult | undefined;
    // Real chat owns the terminal. Keep stderr progress for tests and --json,
    // which read it, and stop writing it once the console is up.
    let chatQuiet = false;
    const launchDeps = {
      runner,
      startRunner: panes.startRunner,
      signal: startupAbort.signal,
      readStartTime,
      readMembers: () => roomWithMembers(runtime, parsed, targetRoomId)?.members ?? null,
      dataDir,
      record,
      joinTimeoutMs,
      sleep: options.sleep,
      now: options.now,
      onProgress: options.onResult ? undefined : (message: string) => {
        if (!chatQuiet) process.stderr.write(`[tt up] ${message}\n`);
      }
    };
    try {
      if (handsOverToChat && plan.status === "ready" && plan.steps.length > 0 && targetRoomId) {
        const feed = new LaunchStatusFeed();
        let chatClosed = false;
        let markPanesReady!: () => void;
        const panesReady = new Promise<void>((resolve) => { markPanesReady = resolve; });
        const launchPromise = executeWorkspaceLaunch(plan, {
          ...launchDeps,
          handoverMs: CHAT_HANDOVER_MS,
          returnOnInterrupt: true,
          onPanesReady: () => markPanesReady(),
          onAgentUpdate: (outcome) => feed.push(outcome)
        });
        const settled = launchPromise.then(
          (value) => value,
          (error: unknown) => {
            // Chat still owns the terminal. Show the failure there instead of
            // throwing past the raw-mode console and leaving it running.
            if (!chatClosed) feed.fail(error instanceof Error ? error.message : String(error));
            throw error;
          }
        ).finally(() => feed.close());
        const readyOrDone = await Promise.race([
          panesReady.then(() => "ready" as const),
          settled.then(() => "done" as const)
        ]);
        if (readyOrDone === "ready") {
          chatStartedEarly = true;
          stopStartupSignals();
          if (typeof runtime.commands.armLaunchCatchup === "function") {
            const cursor = runtime.commands.getRoomState({
              room_id: targetRoomId, agent_id: actor, read_only: true
            }).cursor_event_seq ?? 0;
            runtime.commands.armLaunchCatchup({
              room_id: targetRoomId, from_seq: cursor, harnesses: agentsToLaunch
            });
          }
          const notice = `Starting ${agentsToLaunch.join(", ")}. Each result shows up here as it arrives.`;
          if (!options.startLocalChat) chatQuiet = true;
          const chatPromise = (options.startLocalChat
            ? options.startLocalChat(runtime, contextPath, targetRoomId, { settled, updates: feed })
            : handleChatCommand(runtime, parseCommand(["chat", contextPath, "--in", targetRoomId]), {
                launch_notice: notice, launch_status: feed
              })
          ).finally(() => { chatClosed = true; startupAbort.abort(); });
          try {
            result = await settled;
          } catch {
            // The feed already carried this into the open chat. Falling
            // through waits for the operator to leave that console.
          } finally {
            // Starts have settled (or were aborted because chat exited). Later
            // /invite and room moves must not wait for the rest of the chat session.
            releaseOnce();
          }
          await chatPromise;
        } else {
          result = await settled;
        }
      } else {
        result = await executeWorkspaceLaunch(plan, {
          ...launchDeps,
          ...(handsOverToChat ? { handoverMs: CHAT_HANDOVER_MS } : {})
        });
      }
    } finally {
      stopStartupSignals();
    }
    if (!result) return;
    if (folderTrust.length > 0) result.folder_trust = folderTrust;
    if (ignoredPin && shouldUseJson(parsed)) result.next_steps.unshift(`${pinWarning.detail} ${pinWarning.remedy}`);
    if (skipped && shouldUseJson(parsed)) result.next_steps.unshift(skipped);
    if (shouldUseJson(parsed)) result.next_steps.unshift(...launchNotices);
    if (!chatStartedEarly && result.chat.state === "ready" && targetRoomId) {
      if (!terminal || harnessShell) {
        result.next_steps.push(`Run tt chat --in ${targetRoomId} in this pane to open the console.`);
      } else {
        localChatRoomId = targetRoomId;
      }
    }
    if (options.onResult) options.onResult(result);
    else completed = { plan, result, roomId: targetRoomId };
  } finally {
    releaseOnce();
  }
  // The real console already showed each result. A summary after /quit would
  // cover that transcript, and a partial launch would exit nonzero after the
  // operator had left. Tests inject startLocalChat and still read the summary.
  if (completed && !(chatStartedEarly && !options.startLocalChat)) {
    const { result, plan, roomId } = completed;
    const approval = roomId && (result.status === "launched" || result.status === "nothing_to_do" ||
      result.agents.some(agent => agent.state === "started" || agent.state === "confirmed" || agent.state === "joined_unverified"))
      ? await approveKeeperAfterLaunch(runtime, parsed, roomId, env, options.approvalPrompter) : undefined;
    printResult(parsed, { ...result, ...approval }, () => [renderResult(plan, result, { env, homeDir: options.homeDir }), approval?.keeper_message].filter(Boolean).join("\n"));
    if (result.status !== "launched" && result.status !== "nothing_to_do") process.exitCode = 1;
  }
  // Explicit --timeout still waits, then opens chat after the lock is released.
  // The early handover path already attached chat above.
  if (localChatRoomId) {
    if (options.startLocalChat) await options.startLocalChat(runtime, contextPath, localChatRoomId);
    else await handleChatCommand(runtime, parseCommand(["chat", contextPath, "--in", localChatRoomId]));
  }
}

function parseTopology(parsed: ParsedCommand): LaunchTopology {
  const newTab = hasOption(parsed, "new-tab");
  const newWorkspace = hasOption(parsed, "new-workspace");
  if (newTab && newWorkspace) {
    throw new Error("--new-tab and --new-workspace are mutually exclusive.");
  }
  return newWorkspace ? "new-workspace" : newTab ? "new-tab" : "here";
}

// Live members are matched by the planner itself; this adds headless workers.
function workerSeats(agents: readonly LaunchAgent[], roomPath: string, workers: readonly ServerWorkerStatus[],
  resolveRoom: RoomResolver): Partial<Record<LaunchAgent, SeatOccupant>> {
  const seats: Partial<Record<LaunchAgent, SeatOccupant>> = {};
  for (const harness of agents) {
    const occupied = findOccupiedSeat({ harness, roomCanonicalPath: roomPath, members: [], workers, resolveRoom });
    if (occupied) seats[harness] = occupied;
  }
  return seats;
}

// Membership of the pinned room only; another room is a different room.
function roomWithMembers(runtime: Runtime, parsed: ParsedCommand, roomId: string | null) {
  if (!roomId) return null;
  const identity = deriveCliIdentity(parsed);
  const state = runtime.commands.getRoomState({ room_id: roomId, agent_id: identity.agent_id, read_only: true });
  return { room_id: roomId, members: state.members };
}

export function renderPlan(
  plan: WorkspaceLaunchPlan,
  trustDisplay: Pick<FolderTrustOptions, "env" | "homeDir"> = {}
): string {
  const blocked = plan.status === "blocked";
  const lines = [
    `Launch preview for ${plan.canonical_path} (${plan.topology}) — ${plan.status}`,
    "",
    "Checks:"
  ];
  for (const check of plan.checks) {
    const remedy = check.remedy ? ` (fix: ${check.remedy})` : "";
    lines.push(`  ${check.status.padEnd(9)} ${check.name}: ${check.detail}${remedy}`);
  }
  const chatSummary = blocked && plan.chat.action === "launch"
    ? "blocked — nothing will launch until failed checks pass"
    : `${plan.chat.action}${plan.topology === "here" && plan.chat.action === "launch" ? " in the caller pane once the panes exist" : plan.chat.reason ? ` — ${plan.chat.reason}` : ""}`;
  lines.push("", `Chat console: ${chatSummary}`, "", "Agents:");
  for (const agent of plan.agents) {
    const experimental = agent.experimental ? " [experimental]" : "";
    const outcome = agent.action === "launch"
      ? blocked
        ? "blocked — nothing will launch until failed checks pass"
        : `launch as ${agent.herdr_name} (prompt via ${agent.prompt_delivery.replace("_", " ")})`
      : `${agent.action} — ${agent.reason}`;
    lines.push(`  ${agent.agent}${experimental}: ${outcome}`);
  }
  if (!blocked && plan.folder_trust && plan.folder_trust.length > 0) {
    lines.push("", "Folder trust:", ...renderFolderTrustPreviewLines(plan.folder_trust, trustDisplay));
  }
  if (plan.status === "ready" && plan.steps.length === 0) {
    lines.push("", "Nothing to launch: every requested agent and the chat console are already in this room.");
  }
  if (!blocked && plan.steps.length > 0) {
    lines.push("", plan.backend === "tmux"
      ? "Steps (nothing has been run; tt performs each Herdr verb with tmux):"
      : "Steps (nothing has been run):");
    plan.steps.forEach((step, index) => {
      lines.push(`  ${index + 1}. ${step.description}`, `     ${step.argv.map(shellQuote).join(" ")}`);
    });
  }
  return lines.join("\n");
}

export function renderResult(
  plan: WorkspaceLaunchPlan,
  result: WorkspaceLaunchResult,
  trustDisplay: Pick<FolderTrustOptions, "env" | "homeDir"> = {}
): string {
  const lines = [`Launch for ${result.canonical_path} (${plan.topology}) — ${result.status}`, ""];
  if (result.destination) {
    const destination = result.destination;
    lines.push(`Destination: ${destination.workspace_id ?? "workspace"}, ${destination.tab_id ?? "tab"}${destination.tab_number !== null ? ` (tab ${destination.tab_number})` : ""}, label ${destination.label}${destination.focused ? " — shown" : " — select manually"}`, "");
  }
  if (result.status === "blocked") {
    for (const check of plan.checks.filter((candidate) => candidate.status === "failed")) {
      lines.push(`  failed    ${check.name}: ${check.detail}${check.remedy ? ` (fix: ${check.remedy})` : ""}`);
    }
  }
  const chatPane = result.chat.pane_id ? ` (${result.chat.pane_id})` : "";
  lines.push(`Chat console: ${result.chat.state}${chatPane}${result.chat.detail ? ` — ${result.chat.detail}` : ""}`);
  for (const agent of result.agents) {
    const pane = agent.pane_id ? ` (${agent.pane_id})` : "";
    const member = agent.member_id ? ` as ${agent.member_id}` : "";
    lines.push(`  ${agent.agent}: ${agent.state}${pane}${member}${agent.detail ? ` — ${agent.detail}` : ""}`);
  }
  const trustLines = result.folder_trust ? renderFolderTrustSummaryLines(result.folder_trust, trustDisplay) : [];
  if (trustLines.length > 0) {
    lines.push("", ...trustLines);
  }
  if (result.next_steps.length > 0) {
    lines.push("", "Next:", ...result.next_steps.map((step) => `  - ${step}`));
  }
  return lines.join("\n");
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
