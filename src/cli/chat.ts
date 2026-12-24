import { MAX_MESSAGE_BODY_BYTES, MESSAGE_BODY_BYTE_WARNING } from "../message-limits.js";
import { readUpdateStatus, updateStatusLines } from "../update-status.js";
import { randomUUID } from "node:crypto";
import { chatManagementKey, renderChatManagement, type ChatManagementItem, type ChatManagementMenu } from "./chat-management.js";
import { PortalActions, PORTAL_ACTIONS } from "../portal/actions.js";
import { hasHeadlessAccessAcknowledgment, HEADLESS_ACCESS_NOTICE } from "../headless-access.js";
import { formatPortalRoomStart, parseChatRoomStartArgs, startPortalRoom } from "../portal/room-start.js";
import { bringWorkerRoomUp } from "../server/down-room-recovery.js";
import { formatWorkerModelChangeResult, formatWorkerModelLines } from "./server-commands.js";
import { modelEnvironment } from "../server/model-members.js";
import { parseCommand } from "./parser.js";
import { modelsCommand, formatModels, createModelPicker } from "./models.js";
import { ServerStore, serverDatabasePath } from "../server/state.js";
import { readLiveServerCapabilities, readServerOwnerLock } from "../server/daemon.js";
import { systemProcessLiveness } from "../server/run.js";
import { inspectServerState } from "../server/root.js";
import { ARCHIVED_ROOM_WORKER_REASON } from "../server/worker-control.js";
import { modelUpgradeMessage, requestWorkerModelChange, requiredModelCapability, type WorkerModelActionMode } from "../server/worker-model.js";
import { readPortalSnapshot } from "../portal-model.js";
import { collectProfileGarbage } from "../profile-gc.js";
import { formatProfileGc } from "./gc.js";
import { reconfirmLabel } from "./open-summary.js";
import { formatRoomDown, roomDownStatusLine } from "./room-down.js";
import { formatRoomHandoffHeader, NO_ACTIVE_ROOM_HANDOFF } from "./room-handoff-view.js";
import { createSystemHerdrRunner, readHerdrContext, type HerdrRunner } from "../herdr.js";
import { readHerdrPluginState } from "../herdr-plugin.js";
import { startChatLinkServer, type ChatLinkServer } from "./chat-links.js";
import { InlinePinHistory, appendNativeHistory } from "./inline-pin-history.js";
import { NativeScrollLedger, subscribePaneScroll, type PaneScrollSubscription } from "./native-scroll.js";
import { isHumanAttentionMessage } from "../human-attention.js";
import { formatChatNotice, type ChatNoticeKind } from "./chat-notice.js";
import { resolveAttentionFrame, renderAttention, type HumanAttention } from "./chat-attention.js";
import { fileURLToPath } from "node:url";
import { checkRelease, readReleaseCache, releaseNotice, type ReleaseNotice } from "../release-status.js";
import { isStandalone, isManagedRelease, standaloneRoot, standaloneInstallDir } from "../standalone-mode.js";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { planChatInterrupts } from "./chat-interrupt.js";
import { interruptCodexThread } from "./codex-interrupt.js";
import { interruptCodexHerdr } from "./codex-herdr-interrupt.js";
import { ChatImages } from "./chat-images.js";
import { chatThemeName, paintStyle, setChatTheme, terminalColorMode, themeStyle } from "./theme.js";
import { ChatInputController, type ChatModalKey } from "./chat-input.js";
import { ChatReadTracker, type ChatReadTrackerOptions } from "./chat-read-tracker.js";
import { createRolesEditor, renderRolesEditor, rolesEditorKey, rolesEditorDraft, rolesEditorDirty, rolesEditorRows, refreshRolesEditor, type RolesEditorState } from "./roles-editor.js";
import { applyRoleChanges, liveAgents, parseRoleList, parseRoleSubject, roomRoleBlock } from "./role-commands.js";
import { readUserRoleDefaults, harnessOf } from "../roles.js";
import { resolveInstructionPaths } from "../instructions.js";
import { loadRoleDefinitions, parseRoleDefinitionsDetailed, stripRolesSection, effectiveSharedInstructions } from "../role-definitions.js";
import { applyRoleDraft, previewRoleDraft } from "./role-draft.js";
import { editTextInTerminal, ExternalEditorError } from "./external-editor.js";
import {
  CLOSED_GROUP, createGoalsPanel, goalEditorChanges, goalEditorTemplate, goalReaderPage, moveGoalsSelection, parseGoalEditorText,
  refreshGoalsPanel, renderGoalsPanel, selectGoal, selectedGoal, setClosedExpanded, type GoalsPanel
} from "./goals-panel.js";
import type { RoomGoal } from "../types.js";
import { resolveRoomSelector, roomShortName, selectedRoom } from "./room-selector.js";
import { insideNestedRepository, isWithinOrSame, resolveContextPath } from "../path-resolution.js";
import { createMemberMenu, memberMenuKey, renderMemberMenu, type MemberMenu } from "./member-menu.js";
import { RoomNavigator, type NavigatorRoom, type NavigatorSet } from "./room-navigator.js";
import { readServerSnapshot, type ServerSnapshot } from "../server/snapshot.js";
import { serverRootFor } from "../server/root.js";
import { serverPaths } from "../server/run.js";
import { formatInterruptOutcome, formatSteerOutcome, requestWorkerInterrupt, requestWorkerSteer, setWorkerStallInterrupt } from "./server-commands.js";
import { readSeatSnapshot, seatHarnessLabel } from "../seat-census.js";
import { readSetStatus, renderSetStatusText, setStatusReader } from "./set-status.js";
import { refreshSetPanelView, renderSetPanel, setPanelKey, setPanelText, type SetPanel } from "./set-panel.js";
import { keeperRenameLines, keeperRenameNoticeLine, renameKeeper, tellRenamedKeeper } from "../keeper-rename.js";
import { listServerKeepers, restartServerKeeper, serverKeeperLine, setServerKeeperRemoteControl, startServerKeeper, stopServerKeeper } from "../keeper-server.js";
import { createKeeperMoveConfirm, createKeeperPicker, keeperListLines, keeperPickerKey, refreshKeeperPicker, renderKeeperPicker, type KeeperPicker } from "./keeper-picker.js";
import {
  EMPTY_HEADLESS_VIEW, createHeadlessLookups, headlessBusyMembers, headlessCountParts, headlessCounts, headlessMarker, headlessTransitions, headlessWhoLines,
  routeHeadlessWorkers, unopenedHeadlessRooms, workersInRoom, type HeadlessView, type HeadlessWorker
} from "./chat-server.js";
import { createDeclaredRoom, formatDependency, formatKeeperNotice, formatReconfirmed, serverKeeperStartLines } from "./room-admin.js";
import { inviteToRoom, parseInviteHarness, renderHeadlessInvite, renderChatPaneInvite, type InviteCommandOptions } from "./room-invite.js";
import type { InviteMode } from "../types.js";
import type { LaunchAgent } from "../workspace-launch.js";
import { resolveChatKick } from "./chat-kick.js";
import { kickAndStop, previewKickStop } from "./kick-stop.js";
import {
  ChatTranscript,
  renderChatScreen,
  diffChatFrame,
  getChatCompletions,
  formatChatHelp,
  renderInlinePanel,
  renderInlineTopPanel,
  inlineBrowsingFrame,
  inlineCursorRow,
  textWidth,
  truncateStyled,
  wrapStyledLine,
  chatTranscriptHeight,
  inlineTopTranscriptHeight,
  chatWheelRegion,
  chatMemberAt,
  chatRosterAt,
  CHAT_COMMANDS,
  blockerPage,
  hasBlockerPreview,
  type BlockersPanel,
  renderBlockersMenu,
  type ChatFrame
} from "./chat-view.js";
import type { Readable, Writable } from "node:stream";

import { resolveDataDir } from "../config.js";
import { ProtocolError, isSqliteBusy } from "../errors.js";
import { hasHookInterrupt, requestHookInterrupt } from "../interrupt-flags.js";
import { createChatIdentity, runningInsideHarness, type DerivedIdentity } from "../identity.js";
import { describeCodexWakeError, shouldUseJson } from "./output.js";
import {
  HUMAN_CHAT_SESSION_KIND,
  type AgentId,

  type EventType,
  type MessageDelivery,
  type PathRoom,
  type RoomEvent,
  type RoomMember,
  type LostMember,
  type HeldRecipient
} from "../types.js";
import type { ChatRoomCompletion } from "./chat-view.js";
import {
  formatRoomStrip,
  buildNameResolver,
  trackMembershipNames,
  ROSTER_LEGEND,
  describeUnreachableRemedy,
  isHeldMember,
  isUnreachableMember,
  formatChatEvent,
  chatSectionLabel,
  startsChatConversation,
  isChatConversationActivity,
  formatChatAgent,
  describeMemberState,
  parseChatInput,
  resolveChatRecipients,
  describeHeldRecipient,
  describeLostMembers,
  sanitizeChatText,
  EVERYONE_SELECTORS
} from "./chat-format.js";
import { lostMemberLabel } from "../lost-member.js";
import {
  getStringOption,
  hasOption,
  parseOptionalInteger,
  type ParsedCommand
} from "./parser.js";
import type { Runtime } from "./runtime.js";
import { ENHANCED_KEYS_OFF, ENHANCED_KEYS_ON } from "./terminal-keys.js";
import { deriveCliIdentity, isOperatorShellIdentity } from "./identity.js";
import { readClipboardText } from "../clipboard.js";

const DEFAULT_HISTORY = 20;
const HISTORY_SCAN_EVENTS = 500;
const DEFAULT_POLL_MS = 250;
const PRESENCE_REFRESH_MS = 30_000;
const STATUS_REFRESH_MS = 10_000;
const STRIP_REFRESH_MS = 2_000;
// Server worker state is read at most this often, and a worker's room
// path is resolved again after the route expires.
const HEADLESS_REFRESH_MS = 2_000;
const HEADLESS_IDLE_RECHECK_MS = 30_000;
const HEADLESS_ROUTE_TTL_MS = 10_000;
// A running console delivers wakes that a restricted sender (a desktop app
// denied the agents' sockets) left pending, and retries unconfirmed ones.
const WAKE_RELAY_MS = 60_000;
const RECEIPT_POLL_MS = 1_000;
const RECEIPT_BATCH = 200;
const MAX_AWAITED_RECEIPTS = 1_000;
const STATE_CHANGE_EVENTS = new Set<EventType>([
  "join",
  "leave",
  "kick",
  "session_superseded",
  "claim",
  "release",
  "pass",
  "takeover",
  "reservation_expired", "keeper_changed", "room_closing", "down_requested", "room_parked", "room_stopping", "room_down_cancelled", "room_down", "room_reopened", "room_moved",
  "worker_held", "worker_attention", "worker_steered", "pane_handoff", "room_idle_check", "room_idle_wait", "room_idle_escalated"
]);
const OWNERSHIP_EVENTS: EventType[] = ["claim", "takeover"];
const CONVERSATION_EVENTS: EventType[] = [
  "message_sent",
  "join",
  "leave",
  "kick",
  "invite",
  "close", "keeper_changed", "room_closing", "room_parked", "room_stopping", "room_down_cancelled", "room_down", "room_reopened", "room_resumed", "room_handoff_saved", "room_moved",
  "worker_held", "worker_attention", "worker_steered", "worker_approval_denied", "pane_handoff", "room_idle_check", "room_idle_wait", "room_idle_escalated"
];

// Shared across room switches within one `tt chat` process.
export interface ChatConsoleState {
  /** Images attached in this console; their markers survive room switches. */
  images?: ChatImages;
  theme_source?: string;
  inviteOptions?: InviteCommandOptions;
  /** Coordination root whose rooms the strip lists. */
  anchor: string;
  /** Rooms this console has joined; it stays a member until chat exits. */
  visited: Set<string>;
  /** Highest event seq viewed per room; unread counts start after it. */
  last_seen: Map<string, number>;
  /** Unread counting for never-viewed rooms starts at the console's start. */
  start_seq: number;
  /** Unsent draft per room, restored on return. */
  drafts: Map<string, string>;
  /**
   * Rooms joined as an observer only because they are listed, so agents there
   * can address the operator. Left again once a room drops off the strip.
   */
  subscribed: Set<string>;
  /** Highest seq of messages addressed to this console already shown inline. */
  directed_seen: Map<string, number>;
  /**
   * When this console opened. It sets the history-dimming day for every room
   * the console visits, so a room switch after midnight changes nothing.
   */
  opened_at?: Date;
}

export type ChatSessionExit = { kind: "quit" } | { kind: "switch"; room: PathRoom };

export interface ChatSessionOptions {
  runtime: Runtime;
  identity: DerivedIdentity;
  context_path: string;
  /** Join exactly this room instead of resolving context_path. */
  room_id?: string;
  /** Multi-room state; without it chat stays in one room. */
  console?: ChatConsoleState;
  /**
   * Show and use up pending one-time profile notices. Only a person at a real
   * terminal qualifies; a piped or harness-run chat leaves them pending.
   */
  profile_notices?: boolean;
  /** Apply profile cleanup only in a console launched by the operator. */
  profile_gc_apply?: boolean;
  /** Manage rooms only in a console launched by the operator. */
  room_management?: boolean;
  /** Optional harness-environment detector override for operator-shell checks (defaults to runningInsideHarness). */
  inside_harness?: () => boolean;
  /** Chat membership is human. Only the native caller of this command may inspect a failed notice. */
  noticeCaller?: () => DerivedIdentity;
  input: Readable;
  output: Writable;
  terminal: boolean;
  color: boolean;
  history: number;
  show_turn_events: boolean;
  poll_ms?: number;
  theme_source?: string;
  inviteOptions?: InviteCommandOptions;
  mouse?: boolean;
  herdr?: { pane_id: string; runner: HerdrRunner; socket_path?: string };
  // Inline mode prints into the terminal's normal screen instead of taking it
  // over, so the terminal (or multiplexer) keeps scrollback, selection, and
  // copy. The pinned full-screen layout stays available behind --fullscreen.
  inline?: boolean;
  /** Timing and clock overrides for visible-while-active message reading. */
  read_presence?: ChatReadTrackerOptions;
  /** Shown once when tt up opens chat before agent starts have settled. */
  launch_notice?: string;
  /** Agent outcomes that arrive while this console is open. */
  launch_status?: AsyncIterable<{ agent: string; state: string; detail: string }>;
}

// Native terminal scrollback owns wheel scrolling and selection. --fullscreen
// retains the alternate-screen viewport and its keyboard scrolling controls.
export function chatInlineEnabled(parsed: ParsedCommand): boolean {
  return !hasOption(parsed, "fullscreen");
}

// A dumb terminal can neither draw the panel's cursor movement nor edit a
// draft: Node's readline swaps in its dumb line writer whenever TERM=dumb, even
// with terminal mode requested, so arrows and Ctrl+A arrive as literal text.
// Plain line mode is the honest experience there.
export function chatTerminalCapable(
  stdin: { isTTY?: boolean },
  stdout: { isTTY?: boolean },
  env: NodeJS.ProcessEnv
): boolean {
  return Boolean(stdin.isTTY && stdout.isTTY) && env.TERM !== "dumb";
}

// Labels say what is known, never more. "unreachable" needs a definite
// transport failure, or a server that found no receiver, wake route or
// check-in history for the member. One that reads held messages between turns,
// such as a Grok that will pick it up at its next tool call, is only held.
export function describeChatDelivery(delivery: MessageDelivery): string {
  if (delivery.transport === "codex_queue") {
    if (delivery.status === "pending" && !delivery.state) return "not acknowledged yet";
    const diagnostic = describeCodexWakeError(delivery.error, delivery.error_detail);
    if (diagnostic) return diagnostic;
  }
  if (delivery.state === "failed" || delivery.status === "unreachable") return "unreachable";
  if (delivery.status === "receiver") return "queued";
  if (delivery.error === "held_for_wait") return "held until it next checks in";
  if (delivery.error === "manual_standby") return "waiting for resume";
  if (delivery.state === "queued" && delivery.interrupt_status === "unsupported") return "queued; immediate interrupt unavailable";
  if (delivery.state === "queued" && delivery.interrupt_status === "injected") return "urgent prompt injected";
  if (delivery.state === "ambiguous") return "wake unconfirmed";
  if (delivery.state === "steered") return "steering accepted";
  if (delivery.state === "woken") return "turn started";
  if (delivery.state === "queued") return "queued";
  if (delivery.status === "pending" || delivery.status === "endpoint") return "queued";
  return "not acknowledged yet";
}

export async function handleChatCommand(
  runtime: Runtime,
  parsed: ParsedCommand,
  launch?: { launch_notice?: string; launch_status?: ChatSessionOptions["launch_status"] }
): Promise<void> {
  if (parsed.options.get("theme") === true) throw new Error("--theme needs lantern, tide or dusk.");
  const agentId = getStringOption(parsed, "agent");
  const identity = createChatIdentity(agentId);
  const savedTheme = runtime.commands.getHumanChatTheme(identity.agent_id);
  const explicitTheme = getStringOption(parsed, "theme");
  const theme = explicitTheme ?? process.env.TT_THEME ?? savedTheme ?? "lantern";
  const themeSource = explicitTheme !== undefined ? "--theme" : process.env.TT_THEME !== undefined ? "TT_THEME" : savedTheme ? "saved" : "default";
  setChatTheme(theme);
  const terminal = chatTerminalCapable(process.stdin, process.stdout, process.env);
  const operator = runningInsideHarness() === null;

  // `tt chat #api` names a room; a plain positional is still a path.
  const positional = parsed.positionals[0];
  const explicit = positional?.startsWith("#")
    ? resolveRoomSelector(runtime.commands.listRooms({ include_archived: true }).rooms, positional)
    : selectedRoom(runtime, parsed, process.env, { reopen: true });
  const herdr = terminal ? readHerdrContext() : null;
  await runChatConsole({
    runtime,
    identity,
    // The caller's checkout stays the context even for an explicit room: a
    // room keyed under the main checkout may not exist in this worktree.
    context_path: positional && !positional.startsWith("#") ? positional : process.cwd(),
    room_id: explicit?.room_id,
    input: process.stdin,
    output: process.stdout,
    terminal,
    color: terminal && !process.env.NO_COLOR,
    profile_notices: terminal && !shouldUseJson(parsed) && operator,
    profile_gc_apply: operator,
    noticeCaller: !operator && !hasOption(parsed, "agent") ? () => deriveCliIdentity(parsed) : undefined,
    room_management: operator,
    theme_source: themeSource,
    history: parseOptionalInteger(parsed, "history") ?? DEFAULT_HISTORY,
    show_turn_events: hasOption(parsed, "events"),
    mouse: hasOption(parsed, "no-mouse") ? false : hasOption(parsed, "mouse") ? true : undefined,
    inline: chatInlineEnabled(parsed),
    herdr: herdr ? { pane_id: herdr.pane_id, runner: createSystemHerdrRunner(),
      socket_path: process.env.HERDR_SOCKET_PATH?.trim() || undefined } : undefined,
    launch_notice: launch?.launch_notice,
    launch_status: launch?.launch_status
  });
}

// One console across room switches: `/go` or Alt+←/→ ends the current room's
// session and opens the next with the same identity, drafts, and unread state.
export async function runChatConsole(options: Omit<ChatSessionOptions, "console">): Promise<void> {
  const consoleState: ChatConsoleState = {
    images: new ChatImages({ dataDir: resolveDataDir() }),
    theme_source: options.theme_source,
    anchor: "",
    visited: new Set(),
    last_seen: new Map(),
    start_seq: options.runtime.commands.globalEventSeq(),
    drafts: new Map(),
    subscribed: new Set(),
    directed_seen: new Map(),
    opened_at: new Date()
  };
  let target: { context_path: string; room_id?: string } = { context_path: options.context_path, room_id: options.room_id };
  try {
    for (;;) {
      const exit = await runChatSession({ ...options, ...target, console: consoleState });
      if (exit.kind !== "switch") break;
      target = { context_path: options.context_path, room_id: exit.room.room_id };
    }
  } finally {
    // Switching keeps memberships so agents can still reply; leave them now.
    for (const roomId of new Set([...consoleState.visited, ...consoleState.subscribed])) {
      try { options.runtime.commands.leaveRoom(options.identity, { room_id: roomId }); } catch { /* already gone */ }
    }
  }
}

export { createChatIdentity } from "../identity.js";

// An operator console for a room: joins as a `human_chat` observer (never
// part of turn scheduling), prints recent conversation, then streams every
// room event as chat lines while reading messages from the input.
export interface ParsedChatInviteArgs {
  harness: LaunchAgent;
  model?: string;
  mode?: InviteMode;
  restricted?: boolean;
}

const CHAT_INVITE_USAGE = "Usage: /invite <harness> [--model <model>] [--headless|--pane] [--restricted]";

export function parseChatInviteArgs(raw: string): ParsedChatInviteArgs {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let harnessRaw: string | undefined;
  let model: string | undefined;
  let sawModel = false;
  let wantHeadless = false;
  let wantPane = false;
  let restricted = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--headless") {
      wantHeadless = true;
    } else if (token === "--pane") {
      wantPane = true;
    } else if (token === "--restricted") {
      restricted = true;
    } else if (token === "--model" || token.startsWith("--model=")) {
      if (sawModel) throw new Error("Pass --model at most once.");
      sawModel = true;
      const value = token === "--model" ? tokens[++i] : token.slice("--model=".length);
      if (!value || value.startsWith("-")) throw new Error("--model needs a value.");
      model = value;
    } else if (token.startsWith("-")) {
      throw new Error(`Unknown option ${token}. ${CHAT_INVITE_USAGE}`);
    } else {
      if (harnessRaw !== undefined) throw new Error(CHAT_INVITE_USAGE);
      harnessRaw = token;
    }
  }

  if (wantHeadless && wantPane) {
    throw new Error("--headless and --pane are mutually exclusive.");
  }
  if (!harnessRaw) {
    throw new Error(CHAT_INVITE_USAGE);
  }
  const harness = parseInviteHarness(harnessRaw);
  const mode: InviteMode | undefined = wantHeadless ? "headless" : wantPane ? "pane" : undefined;
  return {
    harness,
    ...(model !== undefined ? { model } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(restricted ? { restricted: true } : {})
  };
}

export async function runChatSession(
  options: ChatSessionOptions
): Promise<ChatSessionExit> {
  const { runtime, identity, output, terminal } = options;
  const fullscreen = terminal && options.inline !== true;
  const inline = terminal && !fullscreen;
  const selfId = identity.agent_id;
  const beforeJoin = runtime.commands.globalEventSeq();
  const joined = runtime.commands.joinPath(identity, {
    context_path: options.context_path,
    room_id: options.room_id,
    reopen_archived: true,
    resume_if_idle: true
  });
  const roomId = joined.room_id;
  let downProgress = runtime.commands.getRoomDown(roomId);
  const isOperator = isOperatorShellIdentity(identity, options.inside_harness ?? (() => runningInsideHarness() !== null));
  let keeper = joined.keeper;
  let keeperStatus = runtime.commands.getRoomKeeper(roomId);
  let overdueBlockers = runtime.commands.listOverdueBlockers(identity, {
    room_id: roomId,
    is_operator: isOperator,
    include_active_waits: true
  });
  const roomKeeperBadge = (): string | null => {
    const current = keeperStatus ?? keeper;
    const overdueCount = overdueBlockers.filter((entry) => entry.state !== "waiting_for_operator").length;
    if (!current) {
      return overdueCount > 0 ? `No keeper · ${overdueCount} overdue` : null;
    }
    const recoverable = keeperStatus?.recoverable_failed ?? 0;
    const manual = keeperStatus?.manual_failed ?? 0;
    const inFlight = keeperStatus?.in_flight_unknown ?? 0;
    const alerts = [
      !current.reachable ? "unverified" : "",
      recoverable > 0 ? `${recoverable} recoverable` : "",
      manual > 0 ? `${manual} manual` : "",
      inFlight > 0 ? `${inFlight} in-flight` : "",
      overdueCount > 0 ? `${overdueCount} overdue` : ""
    ].filter(Boolean);
    return alerts.length ? `${current.alias} · ${alerts.join(" · ")}` : current.alias;
  };
  const countReconfirmation = () => {
    const pending = runtime.commands.getRoomReconfirmation(roomId);
    return pending.goals.length + pending.blockers.length;
  };
  let reconfirmCount = countReconfirmation();
  const lifecycleFooter = () => {
    const status = roomDownStatusLine(downProgress);
    return downProgress?.phase === "down" ? `${status} · /up to reopen` : status;
  };
  let clearedThrough = selfId.startsWith("human:")
    ? runtime.commands.getHumanChatClearCursor({ room_id: roomId, human_id: selfId }) : 0;
  let attention: HumanAttention = selfId.startsWith("human:")
    ? runtime.commands.getHumanAttention({ room_id: roomId, human_id: selfId }) : { messages: [], total: 0 };
  let humanAcknowledged = new Set(attention.acknowledged ?? []);
  let unreadReview: number[] | null = null;
  let visitedUnread: RoomEvent | undefined;
  let unreadVisits = 0;
  let pendingVisit: number | undefined;
  const viewAttention = (): HumanAttention => unreadReview === null ? attention : {
    ...attention, reviewing: true, visited: visitedUnread?.event_seq, current: visitedUnread,
    position: unreadVisits, queued: unreadReview.length,
    messages: attention.messages.filter(event => unreadReview!.includes(event.event_seq))
  };
  let visibleAttention = new Set<number>();
  const readTracker = new ChatReadTracker(options.read_presence);
  let acknowledgingVisible = false;
  let mouseActive = false;
  let releaseStatus: ReleaseNotice | undefined;
  const noticeEnabled = terminal && selfId.startsWith("human:") && isStandalone() && process.env.TT_NO_AUTO_UPDATE !== "1";
  const runningRoot = isStandalone() ? standaloneRoot() : fileURLToPath(new URL("../../", import.meta.url));
  const versionAt = (root: string): string | undefined => {
    try { const value = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
      return typeof value.version === "string" ? value.version : undefined;
    } catch { return; }
  };
  // Capture once: reading current's manifest later would call the old process new.
  const runningVersion = versionAt(runningRoot) ?? "unknown";
  let lastReleaseCheck = -Infinity;
  let releaseChecking = false;
  const refreshReleaseStatus = () => {
    if (!noticeEnabled) return;
    // Only an installer-managed layout can self-update or report an installed update.
    const managed = isManagedRelease(runningRoot);
    const installed = managed
      ? versionAt(path.join(standaloneInstallDir(runningRoot), "current")) : undefined;
    const notice = releaseNotice(runningVersion, readReleaseCache()?.latestVersion, installed);
    const next = notice && !managed ? { ...notice, manual: true } : notice;
    if (JSON.stringify(next) !== JSON.stringify(releaseStatus)) { releaseStatus = next; redraw(); }
    if (!releaseChecking && Date.now() - lastReleaseCheck >= 60_000) {
      lastReleaseCheck = Date.now();
      releaseChecking = true;
      void checkRelease().catch(() => undefined).finally(() => {
        releaseChecking = false;
        if (!closed) refreshReleaseStatus();
      });
    }
  };
  let chatLinks: ChatLinkServer | undefined;
  let nativeScroll: PaneScrollSubscription | undefined;
  const consoleState = options.console;
  let themeSource = consoleState?.theme_source ?? options.theme_source ?? "session";
  consoleState?.visited.add(roomId);
  consoleState?.subscribed.delete(roomId);
  // The active room's repository bounds its strip. Explicit host navigation
  // reanchors it; browsing the navigator alone never changes memberships.
  // A room chosen with --in from another repository brings its own anchor; a
  // keyed path absent on disk falls back to the caller's repository.
  if (consoleState && !consoleState.anchor) {
    consoleState.anchor = fs.existsSync(joined.canonical_path)
      ? resolveContextPath(joined.canonical_path).workspace_root
      : joined.workspace_root;
  }
  let switchTarget: PathRoom | null = null;
  let viewedSeq = 0;
  // The other-rooms strip, and the header forms that also carry the headless marker.
  let baseStrip: string[] = [];
  let roomStrip: string[] = [];
  let stripOrder: PathRoom[] = [];
  // Room badges count exactly what the attention bar would there: messages to
  // this human, across their consoles, until acknowledged. Other traffic is 0.
  const personalUnread = (id: string): number => {
    if (!selfId.startsWith("human:")) return 0;
    try { return runtime.commands.countHumanAttention({ room_id: id, human_id: selfId }); }
    catch { return 0; }
  };
  let cycleOrder: PathRoom[] = [];
  // Server workers, read-only: chat never creates, migrates or changes
  // server state, and never starts or resumes a worker.
  let headless: HeadlessView = EMPTY_HEADLESS_VIEW;
  let headlessHere: Map<string, HeadlessWorker> | null = null;
  let headlessMarkerForms: string[] = [];
  let lastBusySignature = "";
  let lastHeadlessRefresh = 0;
  let lastHeadlessFullRefresh = 0;
  let lastHeadlessFingerprint: string | null = null;
  const statStamp = (filePath: string): string => {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : "-";
  };
  let lastAttentionStamp: string | null = null;
  const roomDbStamp = (): string | null => {
    try {
      const dataDir = resolveDataDir();
      return [roomId, statStamp(path.join(dataDir, "rooms.sqlite")), statStamp(path.join(dataDir, "rooms.sqlite-wal"))].join("|");
    } catch {
      return null;
    }
  };
  const headlessRefreshFingerprint = (): string | null => {
    try {
      const dataDir = resolveDataDir();
      const paths = serverPaths(serverRootFor(dataDir).dir);
      const cursor = runtime.commands.getHostEventCursor();
      return [
        roomId,
        cursor,
        statStamp(paths.lock),
        statStamp(paths.database),
        statStamp(`${paths.database}-wal`),
        statStamp(path.join(dataDir, "server.root.json")),
        statStamp(path.join(dataDir, "supervisor.root.json")),
        statStamp(path.join(dataDir, "supervisor.sqlite")),
        statStamp(path.join(dataDir, "rooms.sqlite")),
        statStamp(path.join(dataDir, "rooms.sqlite-wal"))
      ].join("|");
    } catch {
      return null;
    }
  };
  let blockerCounts = new Map<string, number>();
  const blockerCount = (id: string) => blockerCounts.get(id) ?? 0;
  const headlessLookups = createHeadlessLookups(runtime.commands, HEADLESS_ROUTE_TTL_MS);
  const headlessInRoom = (room: { room_id: string; canonical_path: string }) =>
    workersInRoom(headless, { room_id: room.room_id, room_path: room.canonical_path });
  const busyMembers = () => headlessBusyMembers(headlessInRoom(joined));
  // Blocked workers in this console's repository, outside the current room.
  const blockedElsewhere = (here: readonly HeadlessWorker[]): number => {
    const anchor = consoleState?.anchor;
    if (!anchor) return 0;
    const hereIds = new Set(here.map((worker) => worker.worker_id));
    return headless.workers.filter((worker) => worker.blocked && !hereIds.has(worker.worker_id) &&
      isWithinOrSame(worker.room_path, anchor)).length;
  };
  // The marker leads the header strip, so it survives when the other rooms don't fit.
  const composeStrip = () => {
    const [headlessLong, headlessShort] = headlessMarkerForms;
    const count = blockerCount(roomId);
    const dot = paintStyle(options.color, "2", " · ");
    const combine = (...parts: Array<string | undefined>) => parts.filter(Boolean).join(dot);
    const blocker = count ? paintStyle(options.color, themeStyle("warn"), `${count} blocker${count === 1 ? "" : "s"}`) : "";
    const long = combine(blocker ? `${blocker} · /blockers` : undefined, headlessLong);
    const short = combine(blocker, headlessShort);
    if (!long) { roomStrip = baseStrip; return; }
    roomStrip = [combine(long, baseStrip[0]), combine(short, baseStrip[1]), long, short, blocker].filter(Boolean);
  };
  let roomNames = new Map<string, string>();
  // Every open room in this repository except the current one, for /go completion.
  let goRooms: ChatRoomCompletion[] = [];
  let lastStripRefresh = 0;
  // Other rooms in this repository that have live agents, unread messages, or
  // a past visit. The console joins listed rooms as an observer so agents there
  // can reply to it, and shows messages addressed to it inline. Its own
  // membership never keeps a room listed.
  const refreshStrip = (): boolean => {
    lastStripRefresh = Date.now();
    const previousCount = blockerCount(roomId);
    const previousReconfirmCount = reconfirmCount;
    reconfirmCount = countReconfirmation();
    blockerCounts = new Map(runtime.commands.getBlockerCounts().map(row => [row.room_id, row.count]));
    const blockerChanged = previousCount !== blockerCount(roomId) || previousReconfirmCount !== reconfirmCount;
    if (!consoleState) { composeStrip(); return blockerChanged; }
    const rooms = runtime.commands.listRooms({ read_only: true }).rooms.filter((room) =>
      room.state !== "closed" && room.room_id !== roomId && isWithinOrSame(room.canonical_path, consoleState.anchor) &&
      !insideNestedRepository(room.canonical_path, consoleState.anchor));
    const activity = new Map(runtime.commands.summarizeRoomActivity(selfId, rooms.map((room) => ({
      room_id: room.room_id,
      after_event_seq: consoleState.last_seen.get(room.room_id) ?? consoleState.start_seq
    }))).map((entry) => [entry.room_id, entry]));
    const listed = rooms.filter((room) => {
      const entry = activity.get(room.room_id);
      return Boolean(room.lifecycle) || (entry?.agent_members ?? 0) > 0 || (entry?.unread_messages ?? 0) > 0 || consoleState.visited.has(room.room_id);
    });
    const listedIds = new Set(listed.map((room) => room.room_id));
    for (const id of [...consoleState.subscribed]) {
      if (listedIds.has(id) || consoleState.visited.has(id)) continue;
      try { runtime.commands.leaveRoom(identity, { room_id: id }); } catch { /* already gone */ }
      consoleState.subscribed.delete(id);
    }
    for (const room of listed) {
      if (consoleState.visited.has(room.room_id) || consoleState.subscribed.has(room.room_id)) continue;
      try {
        runtime.commands.joinPath(identity, { context_path: options.context_path, room_id: room.room_id });
        consoleState.subscribed.add(room.room_id);
      } catch { /* the room closed between list and join */ }
    }
    roomNames = uniqueRoomNames([joined, ...listed], consoleState.anchor);
    const allNames = uniqueRoomNames([joined, ...rooms], consoleState.anchor);
    goRooms = rooms.map((room) => {
      const agents = activity.get(room.room_id)?.agent_members ?? 0;
      const where = path.relative(consoleState.anchor, room.canonical_path) || ".";
      const counts = headlessCounts(headlessInRoom(room));
      const blockers = blockerCount(room.room_id);
      const extra = `${blockers ? ` · ${blockers} blocker${blockers === 1 ? "" : "s"}` : ""}${counts.headless ? ` · ${counts.headless} headless` : ""}` +
        `${headlessCountParts(counts).map((part) => ` · ${part}`).join("")}${counts.blocked ? ` · ${counts.blocked} blocked` : ""}`;
      return { name: allNames.get(room.room_id) ?? roomShortName(room), description: `${where} · ${agents} agent${agents === 1 ? "" : "s"}${extra}` };
    }).sort((left, right) => left.name.localeCompare(right.name));
    for (const room of listed) {
      // A visit already showed everything up to last_seen; never replay it.
      const after = Math.max(consoleState.directed_seen.get(room.room_id) ?? 0,
        consoleState.last_seen.get(room.room_id) ?? 0, consoleState.start_seq);
      const directed = runtime.commands.getDirectedMessages({ room_id: room.room_id, agent_id: selfId, after_event_seq: after });
      for (const event of directed) {
        if (!terminal) {
          print(`#${sanitizeChatText(roomNames.get(room.room_id) ?? "room")} › ${sanitizeChatText(nameOf(event.from_agent_id ?? "system"))} → you: ${sanitizeChatText(String(event.payload?.body ?? ""))}`, "message");
        } else {
          const rendered = formatChatEvent(event, formatContext());
          if (rendered) print(`#${sanitizeChatText(roomNames.get(room.room_id) ?? "room")} › ${rendered}`, "message");
        }
      }
      if (directed.length) consoleState.directed_seen.set(room.room_id, directed[directed.length - 1].event_seq);
    }
    stripOrder = listed;
    cycleOrder = rooms;
    const entries = listed.map((room) => ({
      name: roomNames.get(room.room_id) ?? roomShortName(room),
      directed: personalUnread(room.room_id)
    }));
    // The labelled form says what the strip is; the compact one fits narrow headers.
    const next = [formatRoomStrip(entries, formatContext(), true), formatRoomStrip(entries, formatContext())];
    const changed = next.join("\n") !== baseStrip.join("\n");
    baseStrip = next;
    composeStrip();
    return changed || blockerChanged;
  };
  const openRoomAtPath = (target: string, crossRepository = false): PathRoom | null => {
    if (!consoleState) return null;
    // Relative to the caller's checkout when it belongs to this console's
    // repository (a worktree keeps its branch's declarations), else the anchor.
    const caller = resolveContextPath(options.context_path);
    const checkout = caller.workspace_root === consoleState.anchor ? caller.checkout_root ?? consoleState.anchor : consoleState.anchor;
    const directory = path.resolve(checkout, target);
    if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return null;
    const resolved = resolveContextPath(directory);
    if (!crossRepository && (!isWithinOrSame(resolved.room_path, consoleState.anchor) ||
        (resolved.checkout_root !== null && resolved.workspace_root !== consoleState.anchor))) {
      throw new Error(`${directory} belongs to another repository.`);
    }
    return runtime.commands.openRoom({ context_path: directory });
  };
  let roomTree: RoomNavigator | null = null;
  const treeResolvedCache = new Map<string, string>();
  const treeRooms = (): NavigatorRoom[] => {
    const rooms = runtime.commands.listRooms({ read_only: true, include_archived: true }).rooms.filter(room => room.state !== "closed");
    const entries: NavigatorRoom[] = rooms.map(room => {
      if (room.archived_at) return { id: room.room_id, path: room.canonical_path, name: roomShortName(room),
        archived: true, agents: 0, consoles: 0, unread: 0, active: false, last_activity_at: room.archived_at };
      // Agentless reads never join or refresh presence in another room.
      const members = runtime.commands.getRoomState({ room_id: room.room_id, read_only: true }).members.filter(member =>
        member.process_liveness !== "gone" && (member.status === "active" || member.process_liveness === "alive"));
      const agents = members.filter(member => member.session_kind !== HUMAN_CHAT_SESSION_KIND).length;
      const consoles = members.length - agents;
      const workers = headlessInRoom(room);
      const counts = headlessCounts(workers);
      const recovery_workers = workers.filter(worker => worker.can_bring_room_up && worker.down_room_id === room.room_id).map(worker => worker.worker_id);
      return { id: room.room_id, path: room.canonical_path, name: roomShortName(room), agents, consoles,
        active: Boolean(room.lifecycle || room.move) || members.length > 0 || counts.headless > 0 || counts.held > 0 ||
          counts.missing > 0 || blockerCount(room.room_id) > 0,
        lifecycle: room.lifecycle, move: room.move, recovery_workers, ...counts,
        open_blockers: blockerCount(room.room_id),
        last_activity_at: runtime.commands.getRoomActivity({ room_id: room.room_id }).last_event_at ?? "",
        unread: room.room_id === roomId ? 0 : personalUnread(room.room_id) };
    });
    // A headless worker's room that isn't open still gets a row; Enter opens it from the worker's directory.
    return [...entries, ...unopenedHeadlessRooms(new Set(rooms.map(room => room.canonical_path)), headless)];
  };
  const treeSets = (): NavigatorSet[] =>
    runtime.commands.listRoomSets().map(set => ({
      name: set.name,
      paths: set.members.map(member => member.canonical_path)
    }));
  const refreshTree = () => {
    if (!roomTree) return;
    roomTree.rooms = treeRooms();
    roomTree.sets = treeSets();
    roomTree.serverNotice = headless.notice;
  };
  const closeRoomTree = () => { roomTree = null; editor?.setModal(null); redraw(); };
  const resolvedTreeRoom = () => {
    if (!roomTree) return "";
    if (roomTree.view === "rooms") return roomTree.selected;
    const cached = treeResolvedCache.get(roomTree.selected);
    if (cached) return cached;
    const resolved = resolveContextPath(roomTree.selected);
    const nearest = roomTree.rooms.filter(room => isWithinOrSame(roomTree!.selected, room.path))
      .sort((a, b) => b.path.length - a.path.length)[0]?.path;
    const result = nearest && nearest.length > resolved.room_path.length ? nearest : resolved.room_path;
    treeResolvedCache.set(roomTree.selected, result);
    return result;
  };
  const onRoomTreeKey = (key: ChatModalKey) => {
    if (!roomTree) return;
    try {
      const action = roomTree.key(key);
      if (action.kind === "close") closeRoomTree();
      if (action.kind === "manage") { closeRoomTree(); openRoomManagement(action.id); }
      if (action.kind === "go" || action.kind === "create" || action.kind === "room") {
        const room = action.kind === "room"
          ? runtime.commands.listRooms({}).rooms.find(room => room.room_id === action.id && room.state !== "closed")
          : action.kind === "create" ? createDeclaredRoom(runtime, action.path).room : openRoomAtPath(action.path, true);
        if (!room) throw new Error("Directory is no longer available.");
        closeRoomTree();
        switchTo(room, true);
      }
    } catch (error) {
      if (roomTree) { roomTree.confirm = null; roomTree.notice = sanitizeChatText(error instanceof Error ? error.message : String(error)); }
    }
    redraw();
  };
  const openRoomTree = () => {
    if (!consoleState || !editor) { print("Use /go <directory> to open a room."); return; }
    if (rolesPanel || memberMenu || blockersPanel || setPanel || keeperPicker) { print("Close the current editor before opening rooms."); return; }
    treeResolvedCache.clear();
    refreshHeadless(true);
    const sets = treeSets();
    roomTree = new RoomNavigator(consoleState.anchor, treeRooms(), joined.canonical_path, sets);
    if (sets.length > 0 || roomTree.rooms.some(room => room.archived)) roomTree.view = "rooms";
    roomTree.serverNotice = headless.notice;
    editor.setModal(onRoomTreeKey, text => roomTree?.text(text) ?? false);
    redraw();
  };
  let chatManagement: ChatManagementMenu | null = null;
  let chatManagementKeeperSnapshot: { roomId: string; alias: string | null; inbox: string | null } | null = null;
  const chatActions: { current?: PortalActions } = {};
  let managementBusy = false;
  const managementAllowed = new Set(["room.close", "room.archive", "room.restore", "room.reopen", "room.delete", "worker.stop", "worker.remove", "member.remove", "member.detach", "keeper.unassign"]);
  const isManagementOperator = () => selfId.startsWith("human:") && (options.room_management ?? (runningInsideHarness() === null));
  const closeChatManagement = () => { chatManagement = null; chatManagementKeeperSnapshot = null; editor?.setModal(null); redraw(); };
  const runChatManagement = async (item: ChatManagementItem, confirmed: boolean) => {
    if (managementBusy) return;
    if (!isManagementOperator() || !managementAllowed.has(item.action)) {
      print("! Open chat from the operator's shell to manage rooms.");
      return;
    }
    managementBusy = true;
    try {
      chatActions.current ??= new PortalActions(resolveDataDir(), managementAllowed, Date.now, undefined, undefined, identity);
      const response = await chatActions.current.run(item.action, {
        args: item.args, request_id: randomUUID(), ...(confirmed ? { confirmed: true } : {})
      });
      if (!response.body.ok) {
        const notice = response.body.message;
        if (chatManagement) { chatManagement.notice = notice; chatManagement.confirm = null; }
        else print(`! ${sanitizeChatText(notice)}`);
        return;
      }
      if (chatManagement) closeChatManagement();
      print(sanitizeChatText(item.effect ?? item.label) + " · done");
      const leftover = (response.body.result as { note?: unknown } | undefined)?.note;
      if (item.action === "room.close" && typeof leftover === "string" && leftover) print(`! ${sanitizeChatText(leftover)}`);
      if (item.args.room_id === roomId && (item.action === "room.close" || item.action === "room.archive" || item.action === "room.delete")) {
        const replacement = runtime.commands.listRooms({ read_only: true }).rooms.find(room => room.room_id !== roomId && room.state !== "closed");
        if (replacement && consoleState) switchTo(replacement, true);
        else stop();
      }
    } catch (error) {
      print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
    } finally { managementBusy = false; redraw(); }
  };
  const openChatManagement = (
    title: string,
    items: ChatManagementItem[],
    keeperSnapshot: { roomId: string; alias: string | null; inbox: string | null } | null = null
  ) => {
    if (!isManagementOperator()) { print("! Open chat from the operator's shell to manage rooms."); return; }
    if (!items.length) { print("No actions for this item."); return; }
    if (!editor) {
      print([title, ...items.map(item => `  ${item.label}${item.reason ? " · " + item.reason : ""}`)].map(sanitizeChatText).join("\n"));
      return;
    }
    chatManagement = { title, items, selected: 0, confirm: null };
    chatManagementKeeperSnapshot = keeperSnapshot;
    editor.setModal(key => {
      if (!chatManagement || managementBusy) return;
      const result = chatManagementKey(chatManagement, key);
      if (result.kind === "close") closeChatManagement();
      if (result.kind === "submit") {
        if (result.item.action === "keeper.unassign") {
          if (!isManagementOperator()) {
            chatManagement.notice = "Open chat from the operator's shell to manage rooms.";
            chatManagement.confirm = null;
            redraw();
            return;
          }
          const targetRoomId = typeof result.item.args.room_id === "string" ? result.item.args.room_id : roomId;
          const expectedAlias = typeof result.item.args.alias === "string" && result.item.args.alias ? result.item.args.alias : null;
          const liveMove = runtime.commands.getRoomKeeperMoveState(targetRoomId);
          const staleAlias = expectedAlias !== null && liveMove.keeper_alias !== expectedAlias;
          const staleInbox = chatManagementKeeperSnapshot !== null &&
            chatManagementKeeperSnapshot.roomId === targetRoomId &&
            (liveMove.keeper_alias !== chatManagementKeeperSnapshot.alias || liveMove.keeper_inbox !== chatManagementKeeperSnapshot.inbox);
          if (staleAlias || staleInbox || !liveMove.keeper_alias) {
            chatManagement.notice = "The room's keeper changed. Open its menu again.";
            chatManagement.confirm = null;
            redraw();
            return;
          }
          chatManagement = null;
          chatManagementKeeperSnapshot = null;
          openKeeperMoveConfirm({
            targetRoomId,
            targetAlias: null,
            targetInbox: null,
            targetReachable: true,
            expectedAlias,
            moveState: liveMove
          });
          return;
        }
        void runChatManagement(result.item, result.confirmed);
      }
      redraw();
    });
    redraw();
  };
  const findManagedRoom = (id: string) => {
    const snapshot = readPortalSnapshot();
    return snapshot.rooms.find(room => room.id === id) ?? snapshot.archived_rooms.find(room => room.id === id);
  };
  const openRoomManagement = (id: string, only?: (item: ChatManagementItem) => boolean) => {
    const room = findManagedRoom(id);
    if (!room) { print("Room no longer available."); return; }
    const items = room.management_menu.filter(item => !only || only(item));
    openChatManagement("#" + room.name, items);
  };
  const openMemberManagement = (which?: string) => {
    const room = readPortalSnapshot().rooms.find(room => room.id === roomId);
    const entries = [...(room?.agents ?? []).map(agent => ({ id: agent.id, name: nameOf(agent.id), menu: agent.menu })),
      ...(room?.management_workers ?? []).map(worker => ({ id: worker.id, name: worker.id, menu: worker.menu }))];
    const items = entries.filter(entry => !which || entry.id === which || entry.name === which)
      .flatMap(entry => entry.menu.map(item => ({ ...item, label: item.label + " · " + entry.name })));
    openChatManagement("Member actions", items);
  };

  let memberMenu: MemberMenu | null = null;
  let pendingInvite: Promise<void> | undefined;
  const inviteAbort = new AbortController();
  const showHeadlessAccessNotice = (dataDir: string) => {
    if (!hasHeadlessAccessAcknowledgment(dataDir)) print(HEADLESS_ACCESS_NOTICE);
  };
  const invite = (request: LaunchAgent | ParsedChatInviteArgs) => {
    const parsed: ParsedChatInviteArgs = typeof request === "string" ? { harness: request } : request;
    if (pendingInvite) { print("An invite is already in progress."); return; }
    const modelNote = parsed.model ? ` (configured model ${sanitizeChatText(parsed.model)})` : "";
    print(`Inviting ${seatHarnessLabel(parsed.harness)}${modelNote}…`);
    pendingInvite = inviteToRoom(runtime, roomId, parsed.harness, identity, {
      ...options.inviteOptions,
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
      ...(parsed.restricted ? { restricted: true } : {}),
      signal: inviteAbort.signal,
      confirmFullAccess: showHeadlessAccessNotice
    }).then((result) => {
      if (closed) return;
      // The transcript includes the durable invite event. Keep the launch
      // result too, since it explains the mode and any service/startup issue.
      const notices = result.mode === "headless"
        ? [renderHeadlessInvite(result)]
        : renderChatPaneInvite(result, options.inviteOptions);
      for (const notice of notices) print(sanitizeChatText(notice));
      refreshMembers();
      refreshHeadless(true);
      redraw();
    }).catch((error) => {
      if (!closed) print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
    }).finally(() => { pendingInvite = undefined; });
  };
  const closeMemberMenu = () => {
    memberMenu = null;
    editor?.setModal(null);
    redraw();
  };
  const onMemberMenuKey = (key: ChatModalKey) => {
    if (!memberMenu) return;
    const action = memberMenuKey(memberMenu, key);
    const target = memberMenu.target;
    if (typeof action === "object") {
      closeMemberMenu();
      invite(action.invite);
    } else if (action === "close") closeMemberMenu();
    else if (action === "message" && target) {
      closeMemberMenu();
      editor?.setDraft(`@${target} ${editor.draft.line}`);
    } else if (action === "preview_stop" && target) {
      confirmMemberStop(target);
    } else if (action === "kick_stop" && target && memberMenu.stop) {
      const { confirmation, reason } = memberMenu.stop;
      closeMemberMenu();
      void kickAndStop(runtime, identity, { room_id: roomId, target_agent_id: target, confirmed: confirmation, reason })
        .then(result => { refreshMembers(); print(`Removed ${sanitizeChatText(target)}. ${sanitizeChatText(result.stop.result)}`, "ok"); })
        .catch(error => print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`));
    } else if (action === "kick" && target) {
      closeMemberMenu();
      // The operator confirmed the exact session. The existing kick path
      // rechecks current membership and rejects console/self targets.
      submit(`/kick --force ${target}`);
    }
    redraw();
  };
  const openMemberMenu = (target?: string, pickInvite = false) => {
    if (roomTree) { print("Close /rooms before opening member actions."); return; }
    if (rolesPanel || blockersPanel || setPanel || keeperPicker) { print("Close the current menu before opening member actions."); return; }
    if (!editor) {
      print(pickInvite ? CHAT_INVITE_USAGE : "Use /who to list members, /kick <agent> to remove one, or /invite <harness> [--model <model>] to add one.");
      return;
    }
    refreshMembers();
    // Lost members stay reachable: a message waits for them, and a kick ends the membership.
    const agents = [...members.filter(member => member.agent_id !== selfId && member.session_kind !== HUMAN_CHAT_SESSION_KIND)
      .map(member => member.agent_id), ...lostMembers.map(member => member.agent_id)];
    if (target && !agents.includes(target)) { print("That member has left the room."); return; }
    rolesPanel = null;
    memberMenu = createMemberMenu(agents, target);
    if (pickInvite) memberMenu.phase = "invite";
    editor?.setModal(onMemberMenuKey);
    redraw();
  };
  const confirmMemberStop = (target: string, reason?: string) => {
    try {
      const plan = previewKickStop(runtime, roomId, target, selfId);
      if (!editor) {
        print(`${sanitizeChatText(plan.description)}. Use tt kick ${sanitizeChatText(target)} --stop to continue.`);
        return;
      }
      memberMenu = createMemberMenu([target], target);
      memberMenu.phase = "confirm";
      memberMenu.stop = { detail: plan.method === "none" ? `Kick only · ${plan.description}` : plan.description,
        confirmation: plan.confirmation, reason };
      editor.setModal(onMemberMenuKey);
      redraw();
    } catch (error) { print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`); }
  };
  let blockersPanel: BlockersPanel | null = null;
  const confirmBlockers = (ids: string[]) => {
    const confirmed = runtime.commands.confirmBlockers(identity, { room_id: roomId, blocker_ids: ids });
    refreshStrip();
    print(formatReconfirmed(confirmed));
  };
  const openBlockers = (args: string) => {
    const confirm = /^confirm\s+(.+)$/.exec(args);
    if (confirm) {
      confirmBlockers(confirm[1].trim().split(/\s+/));
      return;
    }
    const add = /^add\s+([\s\S]+)$/.exec(args);
    const waitMatch = /^wait\s+(B[1-9]\d*)\s+(\S+)\s+([\s\S]+)$/i.exec(args);
    const withdraw = /^withdraw\s+(B[1-9]\d*)\s+([\s\S]+)$/i.exec(args);
    if (add || waitMatch || withdraw) {
      try {
        let own: string | undefined;
        if (add) {
          const item = runtime.commands.addBlocker(identity, { room_id: roomId, body: add[1] });
          print(`Open blocker ${item.blocker_id}.`);
          own = item.blocker_id;
        } else if (waitMatch) {
          const rawTail = waitMatch[3].trim();
          const askedOperator = /^--asked-operator(?:\s+|$)/.test(rawTail);
          const waitReason = askedOperator ? rawTail.replace(/^--asked-operator\s*/, "") : rawTail;
          const record = runtime.commands.recordKeeperBlockerWait(identity, {
            room_id: roomId,
            blocker_id: waitMatch[1],
            until: waitMatch[2],
            reason: waitReason,
            is_operator: isOperator,
            asked_operator: askedOperator
          });
          overdueBlockers = runtime.commands.listOverdueBlockers(identity, {
            room_id: roomId,
            is_operator: isOperator,
            include_active_waits: true
          });
          print(`Recorded explicit wait #${record.wait_id} on ${record.blocker_id} until ${record.review_at}. Blocker remains open.`);
          own = record.blocker_id;
        } else if (withdraw) {
          const item = runtime.commands.withdrawBlocker(identity, { room_id: roomId, blocker_id: withdraw[1], reason: withdraw[2] });
          print(`Withdrawn ${item.blocker_id}.`);
          own = item.blocker_id;
        }
        // This console already printed its own change; other members' changes
        // since the last look are still announced.
        announceBlockers({ own });
        refreshStrip();
        redraw();
      } catch (error) {
        print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
      }
      return;
    }
    const rows = runtime.commands.listBlockers({
      room_id: roomId,
      viewer: { agent_id: identity.agent_id, process_metadata: identity.process_metadata, is_operator: isOperator }
    });
    if (args) {
      const id = /^show\s+(B[1-9]\d*)$/i.exec(args)?.[1]?.toUpperCase();
      const blocker = rows.find(item => item.blocker_id === id);
      const overdueLine = blocker?.overdue
        ? `\nStatus: open ${blocker.overdue.age_label} · ${blocker.overdue.state_label}${blocker.overdue.explicit_wait?.reason ? ` — ${sanitizeChatText(blocker.overdue.explicit_wait.reason)}` : ""} · next: ${blocker.overdue.next_action}`
        : "";
      print(blocker ? `${reconfirmLabel(blocker.blocker_id, blocker.needs_reconfirm)} · ${sanitizeChatText(blocker.author_agent_id)}\n${sanitizeChatText(blocker.body)}${overdueLine}`
        : "Use /blockers, /blockers show ID, /blockers add <question>, /blockers confirm ID… | confirm all, /blockers wait ID <duration|ISO> --asked-operator <reason>, or /blockers withdraw ID <reason>.");
      return;
    }
    if (!rows.length) { print("No open blockers."); return; }
    if (!editor) {
      print(rows.map(item => {
        const overdueTag = item.overdue
          ? ` [${item.overdue.age_label} · ${item.overdue.state_label}${item.overdue.explicit_wait?.reason ? ` — ${sanitizeChatText(item.overdue.explicit_wait.reason)}` : ""}]`
          : "";
        return `${reconfirmLabel(item.blocker_id, item.needs_reconfirm)}${overdueTag} · ${sanitizeChatText(item.body)}`;
      }).join("\n") + "\n/resolve ID <answer>");
      return;
    }
    if (roomTree || memberMenu || rolesPanel || setPanel || keeperPicker || goalsPanel) { print("Close the current menu first."); return; }
    blockersPanel = { rows, selected: 0, offset: 0, reading: false };
    editor.setModal(key => {
      if (!blockersPanel) return;
      const panel = blockersPanel;
      const blocker = panel.rows[panel.selected];
      const height = panelHeight();
      const preview = hasBlockerPreview(panel, height);
      const close = () => {
        blockersPanel = null;
        editor?.setModal(null);
      };
      if (key === "confirm" && blocker.needs_reconfirm) {
        try {
          confirmBlockers([blocker.blocker_id]);
          panel.rows = runtime.commands.listBlockers({ room_id: roomId });
          panel.selected = Math.max(0, Math.min(panel.selected, panel.rows.length - 1));
          if (!panel.rows.length) close();
        } catch (error) {
          print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
        }
      } else if (key === "escape") {
        if (panel.reading) { panel.reading = false; panel.offset = 0; }
        else close();
      } else if ((key === "enter" && !panel.reading && preview) || (key === "reset" && panel.reading)) {
        close();
        editor?.setDraft(`/resolve ${blocker.blocker_id} `);
      } else if (key === "enter" && !panel.reading) {
        panel.reading = true;
        panel.offset = 0;
      } else if (!panel.reading && (key === "up" || key === "down")) {
        panel.selected = Math.max(0, Math.min(panel.rows.length - 1, panel.selected + (key === "up" ? -1 : 1)));
        panel.offset = 0;
      } else if (((panel.reading || preview) && (key === "page_up" || key === "page_down")) ||
          (panel.reading && (key === "up" || key === "down"))) {
        const page = blockerPage(panel, height, Math.max(1, dimensions().columns - 1));
        const step = key === "up" || key === "down" ? 1 : page.pageSize;
        panel.offset = Math.max(0, Math.min(page.total - page.pageSize,
          page.start + (key === "up" || key === "page_up" ? -step : step)));
      }
      redraw();
    });
    redraw();
  };
  let goalsPanel: GoalsPanel | null = null;
  let goalsBusy = false;
  const errorText = (error: unknown) => sanitizeChatText(error instanceof Error ? error.message : String(error));
  const readGoals = () => ({
    goals: runtime.commands.listGoals({ room_id: roomId, all: true }),
    blockers: runtime.commands.listBlockers({ room_id: roomId, all: true })
  });
  const refreshGoals = () => {
    if (!goalsPanel) return;
    const { goals, blockers } = readGoals();
    refreshGoalsPanel(goalsPanel, goals, blockers);
  };
  const closeGoalWith = (goalId: string, status: "done" | "failed" | "withdrawn", evidence: string) => {
    const goal = runtime.commands.closeGoal(identity, { operator: isOperator, room_id: roomId, goal_id: goalId, status, evidence });
    refreshStrip();
    return goal;
  };
  // Add or edit a goal in $VISUAL/$EDITOR. The edit sends the text it started
  // from, so a goal someone else changed meanwhile is never overwritten.
  const editGoalText = async (goal?: RoomGoal) => {
    if (!goalsPanel || goalsBusy) return;
    goalsBusy = true;
    let notice: string | undefined;
    try {
      const template = goalEditorTemplate(goal);
      const text = await editTextInTerminal(template.text, externalTerminal(), { name: goal ? `${goal.goal_id}.txt` : "goal.txt" });
      // Quitting without changes keeps the goal exactly as it is.
      if (text === template.text) { notice = goal ? `${goal.goal_id} unchanged.` : "No goal added."; return; }
      const edited = parseGoalEditorText(template, text);
      if (!edited.brief) {
        if (goal) throw new Error(`Keep a brief; ${goal.goal_id} was not changed`);
        notice = "No goal added.";
        return;
      }
      if (!goal) {
        if (!edited.completion_criterion) throw new Error("Write what done looks like under # Done when; no goal was added");
        const added = runtime.commands.addGoal(identity, { room_id: roomId, brief: edited.brief, completion_criterion: edited.completion_criterion });
        refreshStrip();
        refreshGoals();
        if (goalsPanel) selectGoal(goalsPanel, added.goal_id);
        notice = `Added ${added.goal_id}.`;
        return;
      }
      if (!edited.completion_criterion) throw new Error(`Keep a completion criterion; ${goal.goal_id} was not changed`);
      // Send only the fields the operator changed, so an untouched field keeps
      // its stored bytes. Both expected values still guard against a stale edit.
      const changes = goalEditorChanges(template, text);
      if (!Object.keys(changes).length) { notice = `${goal.goal_id} unchanged.`; return; }
      const updated = runtime.commands.updateGoal(identity, { room_id: roomId, goal_id: goal.goal_id, ...changes,
        expected_brief: goal.brief, expected_completion_criterion: goal.completion_criterion });
      notice = updated.brief === goal.brief && updated.completion_criterion === goal.completion_criterion
        ? `${goal.goal_id} unchanged.` : `Edited ${goal.goal_id}.`;
    } catch (error) {
      notice = `! ${errorText(error).replace(/[.!?]+$/, "")}.`;
    } finally {
      goalsBusy = false;
      refreshGoals();
      if (goalsPanel) goalsPanel.notice = notice;
      redraw();
    }
  };
  const openGoals = (args: string) => {
    const arg = args.trim();
    const confirm = /^confirm\s+(.+)$/.exec(arg);
    if (confirm) {
      const confirmed = runtime.commands.confirmGoals(identity, { room_id: roomId, goal_ids: confirm[1].split(/\s+/) });
      refreshStrip();
      print(formatReconfirmed(confirmed));
      return;
    }
    const closing = /^close\s+(G[1-9]\d*)\s+(done|failed|withdrawn)\s+([\s\S]+)$/i.exec(arg);
    if (closing) {
      const goal = closeGoalWith(closing[1], closing[2].toLowerCase() as "done" | "failed" | "withdrawn", closing[3].trim());
      refreshGoals();
      print(`Closed ${goal.goal_id} as ${goal.status}.`);
      return;
    }
    if (/^close\b/i.test(arg)) { print("Use /goals close ID done|failed|withdrawn <evidence or reason>."); return; }
    if (arg && arg !== "all" && arg !== "--all") {
      print("Usage: /goals [all | close ID done|failed|withdrawn <evidence> | confirm ID… | confirm all]");
      return;
    }
    const all = arg === "all" || arg === "--all";
    if (!editor) {
      const goals = runtime.commands.listGoals({ room_id: roomId, all });
      if (!goals.length) {
        print(all ? "No goals in this room." : "No open goals in this room. Use /goals all to include closed goals.");
        return;
      }
      const heading = all ? `Goals (${goals.length}):` : `Open goals (${goals.length}):`;
      const lines = goals.map((goal) => {
        const link = goal.dependency_id ? " → " + goal.dependency_id : goal.set_goal_id ? ` → ${goal.set_goal_id}` : "";
        const brief = sanitizeChatText(goal.brief).replace(/\s+/g, " ").trim();
        return `  ${reconfirmLabel(goal.goal_id, goal.needs_reconfirm)}${link} (${goal.status}) · ${brief}`;
      });
      const idleWait = runtime.commands.getRoomIdleWait(roomId);
      if (idleWait) {
        lines.push(`  Idle wait (${idleWait.open_goal_ids.join(", ")} awaiting ${idleWait.open_blocker_ids.join(", ")}): ${sanitizeChatText(idleWait.reason)}`);
      }
      print([heading, ...lines].join("\n"));
      return;
    }
    if (modalActive()) { print("Close the current menu first."); return; }
    const { goals, blockers } = readGoals();
    goalsPanel = createGoalsPanel(goals, blockers, all);
    const activeIdleWait = runtime.commands.getRoomIdleWait(roomId);
    if (activeIdleWait) {
      goalsPanel.notice = `Idle wait (${activeIdleWait.open_goal_ids.join(", ")} awaiting ${activeIdleWait.open_blocker_ids.join(", ")}): ${sanitizeChatText(activeIdleWait.reason)}`;
    }
    editor.setModal(key => {
      if (!goalsPanel || goalsBusy) return;
      const panel = goalsPanel;
      panel.notice = undefined;
      const goal = selectedGoal(panel);
      const close = () => {
        goalsPanel = null;
        editor?.setModal(null);
      };
      if (panel.choosing) {
        // d / f / w arrive through the text handler below; Esc cancels.
        if (key === "escape") panel.choosing = false;
        redraw();
        return;
      }
      if (key === "escape") {
        if (panel.reading) { panel.reading = false; panel.offset = 0; }
        else close();
      } else if (key === "all") {
        void editGoalText();
        return;
      } else if (key === "edit" && goal?.status === "open") {
        void editGoalText(goal);
        return;
      } else if (key === "confirm" && goal?.status === "open") {
        panel.choosing = true;
      } else if (key === "enter" && panel.selected === CLOSED_GROUP) {
        setClosedExpanded(panel, !panel.expanded);
      } else if (key === "enter" && goal && !panel.reading) {
        panel.reading = true;
        panel.offset = 0;
      } else if (!panel.reading && (key === "up" || key === "down")) {
        moveGoalsSelection(panel, key === "up" ? -1 : 1);
      } else if (!panel.reading && (key === "left" || key === "right") && panel.selected === CLOSED_GROUP) {
        setClosedExpanded(panel, key === "right");
      } else if (panel.reading && (key === "up" || key === "down" || key === "page_up" || key === "page_down")) {
        const page = goalReaderPage(panel, panelHeight(), Math.max(1, dimensions().columns - 1), formatContext());
        const step = key === "up" || key === "down" ? 1 : page.pageSize;
        panel.offset = Math.max(0, Math.min(page.total - page.pageSize,
          page.start + (key === "up" || key === "page_up" ? -step : step)));
      }
      redraw();
    }, (text) => {
      // While choosing an outcome, d / f / w pick it; nothing else is typed.
      const panel = goalsPanel;
      if (!panel?.choosing || goalsBusy) return false;
      const status = ({ d: "done", f: "failed", w: "withdrawn" } as const)[text.toLowerCase() as "d" | "f" | "w"];
      const goal = selectedGoal(panel);
      if (!status || !goal) return false;
      goalsPanel = null;
      editor?.setModal(null);
      editor?.setDraft(`/goals close ${goal.goal_id} ${status} `);
      redraw();
      return true;
    });
    redraw();
  };
  let setPanel: SetPanel | null = null;
  const readSetView = (name: string) => {
    const set = runtime.commands.getRoomSet(name);
    if (!set) return null;
    let snapshot: ServerSnapshot;
    try { snapshot = readSeatSnapshot(resolveDataDir()); }
    catch { snapshot = { kind: "unavailable", reason: "state" }; }
    return readSetStatus(setStatusReader(runtime.commands), set, snapshot);
  };
  const refreshSetPanel = () => {
    if (setPanel?.mode !== "view") return;
    refreshSetPanelView(setPanel, readSetView(setPanel.view.set));
  };
  const closeSetPanel = () => { setPanel = null; editor?.setModal(null); };
  const onSetPanelKey = (key: ChatModalKey) => {
    if (!setPanel) return;
    const panel = setPanel;
    try {
      const action = setPanelKey(panel, key);
      if (action.kind === "close") closeSetPanel();
      else if (action.kind === "back") openSet("");
      else if (action.kind === "show") {
        const view = readSetView(action.name);
        if (!view) panel.notice = `No saved set named "${action.name}".`;
        else setPanel = { mode: "view", view, selected: 0, notice: null, picked: true };
      } else if (action.kind === "room" || action.kind === "go") {
        if (!consoleState) { panel.notice = "This console shows one room; open it with tt chat in that folder."; redraw(); return; }
        const room = action.kind === "room"
          ? runtime.commands.listRooms({}).rooms.find(room => room.room_id === action.id && room.state !== "closed")
            ?? openRoomAtPath(action.path, true)
          : openRoomAtPath(action.path, true);
        if (!room) throw new Error("Directory is no longer available.");
        closeSetPanel();
        switchTo(room, true);
      }
    } catch (error) {
      if (setPanel) setPanel.notice = sanitizeChatText(error instanceof Error ? error.message : String(error));
    }
    redraw();
  };
  const openSet = (args: string) => {
    const name = args.trim();
    if (!editor) {
      const sets = runtime.commands.listRoomSets();
      const chosen = name || (sets.length === 1 ? sets[0].name : "");
      if (!chosen) {
        print(sets.length ? `Saved sets: ${sets.map(set => sanitizeChatText(set.name)).join(", ")}. Use /set <name>.`
          : "No saved sets. Save one with: rooms up <dir1> <dir2> --save <name>");
        return;
      }
      const view = readSetView(chosen);
      print(view ? sanitizeChatText(renderSetStatusText(view)) : `No saved set named "${sanitizeChatText(chosen)}". /set lists saved sets.`);
      return;
    }
    if (roomTree || memberMenu || rolesPanel || blockersPanel || keeperPicker) { print("Close the current menu first."); return; }
    if (name) {
      const view = readSetView(name);
      if (!view) { closeSetPanel(); print(`No saved set named "${sanitizeChatText(name)}". /set lists saved sets.`); return; }
      setPanel = { mode: "view", view, selected: 0, notice: null, picked: false };
    } else {
      const sets = runtime.commands.listRoomSets();
      if (!sets.length) { closeSetPanel(); print("No saved sets. Save one with: rooms up <dir1> <dir2> --save <name>"); return; }
      if (sets.length === 1) {
        const view = readSetView(sets[0].name);
        if (!view) { closeSetPanel(); print("That saved set was just removed."); return; }
        setPanel = { mode: "view", view, selected: 0, notice: null, picked: false };
      } else {
        const previous = setPanel?.mode === "view" ? setPanel.view.set : null;
        const selected = Math.max(0, sets.findIndex(set => set.name === previous));
        setPanel = { mode: "pick", sets: sets.map(set => ({ name: set.name, rooms: set.members.length })), selected, notice: null };
      }
    }
    editor.setModal(onSetPanelKey, (text) => {
      if (!setPanel || !setPanelText(setPanel, text)) return false;
      redraw();
      return true;
    });
    redraw();
  };
  let keeperPicker: KeeperPicker | null = null;
  const closeKeeperPicker = () => { keeperPicker = null; editor?.setModal(null); };
  const onKeeperPickerKey = (key: ChatModalKey) => {
    if (!keeperPicker) return;
    const picker = keeperPicker;
    try {
      const action = keeperPickerKey(picker, key, { height: panelHeight(), width: Math.max(1, dimensions().columns - 1) });
      if (action.kind === "close") {
        const cancelNotice = picker.notice;
        closeKeeperPicker();
        if (cancelNotice) print(sanitizeChatText(cancelNotice));
      } else if (action.kind === "designate") {
        // Use the snapshotted room move fence and displayed destination inbox so drift or alias rebinding fails closed.
        const targetRoomId = action.roomId ?? roomId;
        const moveBefore = action.moveState ?? runtime.commands.getRoomKeeperMoveState(targetRoomId);
        try {
          const nextKeeper = runtime.commands.setRoomKeeper(identity, {
            room_id: targetRoomId,
            alias: action.alias,
            ...(action.expectedAlias ? { expected_alias: action.expectedAlias } : {}),
            expected: {
              ...(action.alias !== null && action.inbox ? { inbox: action.inbox } : {}),
              move_fence: {
                v: 1,
                current_inbox: moveBefore.keeper_inbox,
                revision: moveBefore.revision,
                pending_digest: moveBefore.pending_digest
              }
            }
          });
          const moveAfter = runtime.commands.getRoomKeeperMoveState(targetRoomId);
          const changed = moveBefore.keeper_inbox !== moveAfter.keeper_inbox || moveBefore.keeper_alias !== (nextKeeper?.alias ?? null);
          if (changed && moveBefore.pending_deliveries > 0) {
            print(`${moveBefore.pending_deliveries} pending keeper ${moveBefore.pending_deliveries === 1 ? "delivery" : "deliveries"} failed.`);
          }
          if (changed && moveBefore.dispatching_deliveries > 0) {
            print(`${moveBefore.dispatching_deliveries} in-flight ${moveBefore.dispatching_deliveries === 1 ? "delivery continues" : "deliveries continue"} on the previous keeper.`);
          }
          closeKeeperPicker();
          refreshMembers();
        } catch (error) {
          if (action.standalone) {
            closeKeeperPicker();
            refreshMembers();
            print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          } else {
            throw error;
          }
        }
      } else if (action.kind === "unregister") {
        // The operator console may unregister, as rooms keeper unregister does from the operator shell.
        // The list on screen can be old: only the registration that was confirmed is removed,
        // and not if its process has come back.
        const outcome = runtime.commands.unregisterStaleKeeper(identity, { alias: action.alias, incarnation: action.incarnation });
        const said = outcome === "removed" ? `Unregistered ${action.alias}.`
          : outcome === "gone" ? `${action.alias} was already unregistered.`
            : outcome === "replaced" ? `${action.alias} was registered again by another session; nothing was removed.`
              : `${action.alias} is live again; nothing was removed.`;
        refreshMembers();
        const keepers = runtime.commands.listKeepers({ conversationTokens: true });
        if (!keepers.length) {
          closeKeeperPicker();
          print(`${said} ${keeperListLines(keepers)[0]}`);
        } else {
          const freshMove = runtime.commands.getRoomKeeperMoveState(roomId);
          refreshKeeperPicker(picker, keepers, freshMove.keeper_alias, freshMove);
          picker.notice = said;
        }
      }
    } catch (error) {
      if (keeperPicker) {
        refreshMembers();
        const keepers = runtime.commands.listKeepers({ conversationTokens: true });
        if (!keepers.length) {
          closeKeeperPicker();
          print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
        } else {
          const freshMove = runtime.commands.getRoomKeeperMoveState(roomId);
          refreshKeeperPicker(keeperPicker, keepers, freshMove.keeper_alias, freshMove);
          keeperPicker.notice = sanitizeChatText(error instanceof Error ? error.message : String(error));
        }
      }
    }
    redraw();
  };
  const openKeeperMoveConfirm = (input: {
    targetRoomId: string;
    targetAlias: string | null;
    targetInbox: string | null;
    targetReachable: boolean;
    expectedAlias: string | null;
    moveState: ReturnType<typeof runtime.commands.getRoomKeeperMoveState>;
  }) => {
    if (!editor) return;
    const keepers = runtime.commands.listKeepers({ conversationTokens: true });
    refreshMembers();
    keeperPicker = createKeeperMoveConfirm({
      keepers,
      moveState: input.moveState,
      alias: input.targetAlias,
      inbox: input.targetInbox,
      reachable: input.targetReachable,
      roomId: input.targetRoomId,
      expectedAlias: input.expectedAlias
    });
    editor.setModal(onKeeperPickerKey);
    redraw();
  };
  const openKeeperPicker = () => {
    const keepers = runtime.commands.listKeepers({ conversationTokens: true });
    if (!keepers.length) { print(keeperListLines(keepers)[0]); return; }
    if (!editor) { print([...keeperListLines(keepers), "Use /keeper set <alias>."].join("\n")); return; }
    if (roomTree || memberMenu || rolesPanel || blockersPanel || setPanel) { print("Close the current menu first."); return; }
    refreshMembers();
    const moveState = runtime.commands.getRoomKeeperMoveState(roomId);
    keeperPicker = createKeeperPicker(keepers, moveState.keeper_alias, moveState);
    editor.setModal(onKeeperPickerKey);
    redraw();
  };
  let rolesPanel: RolesEditorState | null = null;
  let rolesBase = { projectText: "", defaults: {} as Record<string, string[]>, versions: {} as Record<string, number>, version: 0 };
  let roleBusy = false;
  let rolePreviewKey: string | null = null;
  let externalEditorActive = false;
  const deferredInline: string[] = [];
  const roleOptions = { contextPath: joined.canonical_path };
  const panelHeight = () => Math.max(3, dimensions().rows - 7 - renderAttention(attention, dimensions().columns - 1, dimensions().rows, formatContext()).lines.length);
  const modalActive = () =>
    chatManagement !== null || roomTree !== null || memberMenu !== null || rolesPanel !== null || blockersPanel !== null || setPanel !== null ||
    keeperPicker !== null || goalsPanel !== null;
  const rolesPanelLines = () => chatManagement ? renderChatManagement(chatManagement, panelHeight(), formatContext()) : roomTree ? roomTree.render(panelHeight(), resolvedTreeRoom(), Boolean(formatContext().color)) : memberMenu ? renderMemberMenu(memberMenu, panelHeight(), nameOf, { ...formatContext(), lost: new Map(lostMembers.map((member) => [member.agent_id, lostMemberLabel(member)])) }) : rolesPanel
    ? renderRolesEditor(rolesPanel, formatContext(), panelHeight(), Math.max(1, dimensions().columns - 1))
    : blockersPanel ? renderBlockersMenu(blockersPanel, panelHeight(), Math.max(1, dimensions().columns - 1), formatContext())
    : goalsPanel ? renderGoalsPanel(goalsPanel, panelHeight(), Math.max(1, dimensions().columns - 1), formatContext())
    : setPanel ? renderSetPanel(setPanel, panelHeight(), Math.max(1, dimensions().columns - 1), formatContext())
    : keeperPicker ? renderKeeperPicker(keeperPicker, panelHeight(), Math.max(1, dimensions().columns - 1), formatContext())
    : undefined;
  const closeRolesPanel = () => {
    rolesPanel = null;
    editor?.setModal(null);
    redraw();
  };
  const updateRolePreview = () => {
    if (!rolesPanel) return;
    const key = JSON.stringify(rolesEditorDraft(rolesPanel));
    if (key === rolePreviewKey) return;
    try {
      const preview = previewRoleDraft(runtime, roomId, rolesEditorDraft(rolesPanel), roleOptions);
      rolePreviewKey = key;
      rolesPanel = refreshRolesEditor({ ...rolesPanel,
        definitions: loadRoleDefinitions(roleOptions, preview.project ? { projectText: preview.project.after } : {}),
        notifications: preview.rooms.flatMap(room => [...room.agents].map(([id, reasons]) =>
          `${room.room_id === roomId ? "" : roomShortName(room) + ": "}${nameOf(id)} · ${id} ${reasons.join(", ")}`)) });
    } catch (error) {
      rolesPanel = { ...rolesPanel, notice: `! ${error instanceof Error ? error.message : String(error)}` };
    }
  };
  const openRolesPanel = (selection?: Pick<RolesEditorState, "tab" | "row" | "col" | "showSessions">) => {
    if (roomTree || memberMenu || setPanel || keeperPicker) { print("Close the current panel before opening /roles."); return; }
    const { version, assignments } = runtime.commands.getRoomRoles({ room_id: roomId });
    rolePreviewKey = null;
    const file = resolveInstructionPaths(roleOptions).project;
    rolesBase = { projectText: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", defaults: readUserRoleDefaults(), version, versions: Object.fromEntries(runtime.commands.listRooms({}).rooms.map(room => [room.room_id, runtime.commands.getRoomRoles({ room_id: room.room_id }).version])) };
    rolesPanel = createRolesEditor({ agents: liveAgents(runtime, roomId), assignments, userDefaults: rolesBase.defaults,
      version, definitions: loadRoleDefinitions(roleOptions), globalDefinitions: loadRoleDefinitions(roleOptions, { projectText: "" }), nameOf });
    if (selection) rolesPanel = refreshRolesEditor({ ...rolesPanel, ...selection });
    editor?.setModal(onRolesKey);
    redraw();
  };
  // Hands the terminal to $VISUAL/$EDITOR and takes it back afterwards.
  const externalTerminal = () => ({
    suspend: () => {
      externalEditorActive = true;
      if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
      if (inline) eraseComposer();
      output.write("\u001b[?2026l\u001b[?2004l\u001b[?1004l\u001b[?1000l\u001b[?1006l\u001b[?25h" + ENHANCED_KEYS_OFF + (fullscreen ? "\u001b[?1049l" : ""));
      readTracker.resetVisible();
      mouseActive = false;
      editor?.suspend();
    },
    resume: () => {
      externalEditorActive = false;
      if (closed) return;
      output.write((fullscreen ? "\u001b[?1049h" : "") + "\u001b[?2004h\u001b[?1004h" + ENHANCED_KEYS_ON + (fullscreen && options.mouse ? "\u001b[?1000h\u001b[?1006h" : ""));
      previousFrame = null;
      syncMouse();
      editor?.resume();
      if (inline) {
        // The editor may have moved the cursor anywhere on the normal screen.
        inlineFrame = null;
        inlineReceiptRows.clear();
        output.write("\r\n");
        for (const line of deferredInline.splice(0)) writeInline(line);
        // Re-establish absolute viewport anchors after an editor moved the cursor.
        onResize();
      }
      redraw();
    }
  });
  const editRoleText = async (action: { kind: "edit_role"; name: string } | { kind: "new_role" } | { kind: "edit_instructions" }) => {
    if (!rolesPanel || !editor) return;
    const state = rolesPanel;
    const editKey = action.kind === "edit_role" ? `role:${action.name}` : action.kind;
    let editedText: string | undefined;
    roleBusy = true;
    try {
      const staged = previewRoleDraft(runtime, roomId, rolesEditorDraft(state), roleOptions).project?.after ?? rolesBase.projectText;
      const initial = action.kind === "new_role" ? "## Roles\n\n### new-role\nDescribe this role.\n"
        : action.kind === "edit_role" ? state.definitions.find(d => d.name === action.name)?.text ?? ""
        : stripRolesSection(staged);
      const text = state.rejectedText?.key === editKey ? state.rejectedText.text : initial;
      const edited = await editTextInTerminal(text, externalTerminal(), { name: action.kind === "edit_role" ? `${action.name}.md` : "instructions.md" });
      editedText = edited;
      if (closed || rolesPanel !== state) return;
      if (action.kind === "new_role" && edited === initial && !state.rejectedText) return;
      const draft = { ...state.draft, definitions: { ...state.draft.definitions } };
      if (action.kind === "edit_instructions") {
        if (parseRoleDefinitionsDetailed(edited).definitions.length || parseRoleDefinitionsDetailed(edited).problems.length) throw new Error("Use e/n to edit role definitions; i edits shared project instructions only.");
        if (stripRolesSection(edited).trim() === stripRolesSection(rolesBase.projectText).trim()) delete draft.sharedInstructions;
        else draft.sharedInstructions = edited;
      } else {
        let name: string, body: string;
        if (action.kind === "new_role") {
          const parsed = parseRoleDefinitionsDetailed(edited);
          if (parsed.problems.length || parsed.definitions.length !== 1) throw new Error("Define exactly one valid role under ## Roles / ### role-name.");
          ({ name, text: body } = parsed.definitions[0]);
          if (state.definitions.some(d => d.name === name)) throw new Error(`Role ${name} already exists; select it and press e.`);
        } else { name = action.name; body = edited.trim(); }
        if (state.originalDefinitions.find(d => d.name === name)?.text === body) delete draft.definitions![name];
        else draft.definitions![name] = body;
      }
      // Validate the reconstructed file before accepting the editor text.
      previewRoleDraft(runtime, roomId, { ...rolesEditorDraft(state), ...draft }, roleOptions);
      rolesPanel = { ...state, draft, rejectedText: undefined, notice: "Draft updated. Enter applies; u undoes." };
      updateRolePreview();
    } catch (error) {
      const rejected = error instanceof ExternalEditorError ? error.draftText : editedText;
      if (rolesPanel) rolesPanel = { ...rolesPanel,
        ...(rejected !== undefined ? { rejectedText: { key: editKey, text: rejected } } : {}),
        notice: `! ${(error instanceof Error ? error.message : String(error)).replace(/[.!?]+$/, "")}. Press ${action.kind === "new_role" ? "n" : action.kind === "edit_role" ? "e" : "i"} again to correct the text.` };
    } finally { roleBusy = false; redraw(); }
  };
  const onRolesKey = (key: ChatModalKey) => {
    if (!rolesPanel || roleBusy) return;
    const { state, action } = rolesEditorKey(rolesPanel, key);
    rolesPanel = state;
    if (action.kind === "cancel") { closeRolesPanel(); return; }
    if (action.kind === "undo") { openRolesPanel(); return; }
    if (action.kind === "edit_role" || action.kind === "new_role" || action.kind === "edit_instructions") {
      void editRoleText(action); return;
    }
    if (action.kind === "preview") {
      try {
        const preview = previewRoleDraft(runtime, roomId, rolesEditorDraft(state), roleOptions);
        const row = rolesEditorRows(state)[state.row];
        const defs = state.tab === "room" ? state.definitions : state.globalDefinitions;
        const shared = state.tab === "room" ? effectiveSharedInstructions(harnessOf(action.agent), roleOptions,
          preview.project ? { projectText: preview.project.after } : {}) : "Harness defaults apply in every room without a room/session override. Each project supplies its own shared instructions.";
        rolesPanel = { ...state, preview: `${state.tab === "room" ? "Instructions for" : "Default roles for"} ${row?.label ?? action.agent}\n\n${shared}\n\n` +
          (row?.roles ?? []).map(name => `### ${name}\n${defs.find(d => d.name === name)?.text ?? "No definition."}`).join("\n\n") };
      } catch (error) { rolesPanel = { ...state, view: "grid", notice: `! ${error instanceof Error ? error.message : String(error)}` }; }
      redraw(); return;
    }
    if (action.kind === "apply") {
      if (!rolesEditorDirty(state)) { rolesPanel = { ...state, notice: "No changes to apply." }; redraw(); return; }
      roleBusy = true;
      rolesPanel = { ...state, notice: "Applying…" };
      void applyRoleDraft(runtime, identity, roomId, rolesEditorDraft(state), { ...roleOptions, base: rolesBase })
        .then(result => { if (!closed) { openRolesPanel({ tab: state.tab, row: state.row, col: state.col, showSessions: state.showSessions }); if (rolesPanel) rolesPanel.notice = result.summary; print(sanitizeChatText(result.summary), "ok"); } })
        .catch(error => { rolesPanel = { ...state, notice: `! ${error instanceof Error ? error.message : String(error)}` }; })
        .finally(() => { roleBusy = false; redraw(); });
      return;
    }
    updateRolePreview();
    redraw();
  };
  const switchTo = (room: PathRoom, reanchor = false) => {
    if (room.room_id === roomId) { print(`Already in ${sanitizeChatText(room.canonical_path)}.`); return; }
    if (reanchor && consoleState) consoleState.anchor = "";
    switchTarget = room;
    stop();
  };

  // Agents seen leaving, so addressing one explains why it can't be reached.
  const departedAgents = new Set<string>();
  let members: RoomMember[] = [];
  let lostMembers: LostMember[] = [];
  let owner: string | null = null;
  let ownerSince: string | null = null;
  let reservedFor: string | null = null;
  let nameOf = buildNameResolver([selfId], selfId);
  let showTurnEvents = options.show_turn_events;
  let closed = false;
  let lastPresenceRefresh = 0;
  let namesSignature = "";
  // Fixed for this console's life, across room switches, so midnight never
  // greys the live conversation. A standalone session anchors to its own start.
  const consoleOpenedAt = consoleState?.opened_at ?? new Date();
  let historyBefore: string | undefined;
  let historyCursor = 0;
  let historyExhausted = false;
  let previousConversationEvent: RoomEvent | undefined;
  let printedSection: string | undefined;
  let exitReason: string | null = null;

  const transcript = new ChatTranscript();
  const membershipNames = trackMembershipNames();
  const observeMembershipNames = (events: readonly RoomEvent[]) => {
    const changed = membershipNames.add(events);
    if (changed) transcript.invalidate();
    return changed;
  };
  const images = consoleState?.images ?? new ChatImages({ dataDir: resolveDataDir() });
  let editor: ChatInputController | null = null;
  let rl: readline.Interface | null = null;
  let previousFrame: ChatFrame | null = null;
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let screenActive = false;
  let failure: unknown;
  let hint: string | null = null;
  // The draft a hint was shown over; only editing it clears that hint.
  let hintDraft: string | undefined;
  let interruptHint: { text: string; until: number } | null = null;
  const interruptIndicators = new Map<string,
    { kind: "claude"; session_id: string } | { kind: "timed"; label: string; until: number }>();
  const interruptStatuses = (): ReadonlyMap<string, string> => {
    const now = Date.now();
    const statuses = new Map<string, string>();
    for (const [agentId, indicator] of interruptIndicators) {
      if (indicator.kind === "claude" && hasHookInterrupt("claude", indicator.session_id)) {
        statuses.set(agentId, "stopping");
      } else if (indicator.kind === "timed" && now < indicator.until) {
        statuses.set(agentId, indicator.label);
      } else {
        interruptIndicators.delete(agentId);
      }
    }
    return statuses;
  };
  const draftMessageBytes = (line: string): number => {
    const parsed = parseChatInput(line);
    return parsed.kind === "send" ? Buffer.byteLength(images.take(parsed.body).body, "utf8") : 0;
  };
  const draftByteUsage = (line: string) => {
    const bytes = draftMessageBytes(line);
    if (bytes < MAX_MESSAGE_BODY_BYTES - MESSAGE_BODY_BYTE_WARNING) return undefined;
    const over = bytes > MAX_MESSAGE_BODY_BYTES;
    return { over, label: over ? `${bytes - MAX_MESSAGE_BODY_BYTES} B over ${MAX_MESSAGE_BODY_BYTES}`
      : `${bytes}/${MAX_MESSAGE_BODY_BYTES} B` };
  };
  const canSubmitDraft = (line: string) => draftMessageBytes(line) <= MAX_MESSAGE_BODY_BYTES;
  const currentHint = () => {
    if (interruptHint && Date.now() >= interruptHint.until) interruptHint = null;
    return interruptHint?.text ?? hint;
  };
  const interruptSignature = () => JSON.stringify({
    statuses: [...interruptStatuses()], hint: currentHint()
  });
  let lastInterruptSignature = interruptSignature();
  // One room message can reach several agents, so each event keeps a state per
  // recipient and renders them on a single line under that message.
  const deliveryStates = new Map<number, Map<string, string>>();
  const rememberDelivery = (seq: number, agent: string, state: string) => {
    const states = deliveryStates.get(seq) ?? new Map<string, string>();
    states.set(agent, state);
    deliveryStates.set(seq, states);
    while (deliveryStates.size > 2_000) deliveryStates.delete(deliveryStates.keys().next().value!);
  };
  // Every icon is one terminal cell, so a delivery update never changes how
  // many rows a message header occupies: … pending, ✓ delivered, ! failed.
  const deliveryIcon = (event: RoomEvent, agent: string) => {
    const state = deliveryStates.get(event.event_seq)?.get(agent);
    if (!state || !terminal) return undefined;
    if (state === "delivered") return paintStyle(options.color, themeStyle("ok", terminalColorMode()), "✓");
    if (state === "unreachable") return paintStyle(options.color, themeStyle("error", terminalColorMode()), "!");
    return options.color ? "\u001b[2m…\u001b[0m" : "…";
  };
  // Events whose header shows delivery icons, kept so a receipt can repaint it.
  const trackedEvents = new Map<number, RoomEvent>();
  let lastStatusDraw = Date.now();
  const dimensions = () => ({
    columns: Math.max(1, (output as { columns?: number }).columns ?? 80),
    rows: Math.max(1, (output as { rows?: number }).rows ?? 24)
  });
  const formatContext = () => ({
    self_agent_id: selfId,
    name_of: nameOf,
    membership_name_of: (id: AgentId) => membershipNames.name(id, nameOf),
    color: options.color,
    color_mode: terminalColorMode(),
    show_turn_events: showTurnEvents,
    now: new Date(),
    opened_at: consoleOpenedAt,
    history_before: historyBefore,
    delivery_icon: deliveryIcon,
    pin_link: chatLinks?.url,
    human_acknowledged: (event: RoomEvent) => humanAcknowledged.has(event.event_seq),
    focused_event: visitedUnread?.event_seq,
    tracks_delivery: (event: RoomEvent) => terminal && (deliveryStates.get(event.event_seq)?.size ?? 0) > 0
  });
  const modelCompletions = createModelPicker();
  const completionsFor = (draft: { line: string; cursor: number }) => modelCompletions(draft, headless.workers) ?? getChatCompletions(draft,
    members.filter((member) => member.agent_id !== selfId && member.process_liveness !== "gone")
      .flatMap((member) => [nameOf(member.agent_id), member.agent_id]),
    members.filter((member) => member.agent_id !== selfId && member.session_kind !== HUMAN_CHAT_SESSION_KIND)
      .sort((a, b) => Number(b.process_liveness === "gone") - Number(a.process_liveness === "gone") || a.agent_id.localeCompare(b.agent_id))
      .map((member) => ({ agent_id: member.agent_id, name: member.display_name || nameOf(member.agent_id),
        status: member.process_liveness === "gone" ? "ended" : describeMemberState(member, {
          members, owner, owner_since: ownerSince, reserved_for: reservedFor, now: new Date(),
          columns: dimensions().columns, interrupt_statuses: interruptStatuses(), busy_members: busyMembers()
        }) })), goRooms, headlessInRoom(joined).map(worker => worker.worker_id)).map(choice =>
    choice.label === "/blockers" && reconfirmCount
      ? { ...choice, description: `${reconfirmCount} need review · ${choice.description}` } : choice);
  // Inline drawing: the composer occupies the last rows of the normal screen.
  // Erasing walks back up every row it drew, so a wrapped draft never leaves
  // fragments behind in the scrollback.
  let inlineFrame: ChatFrame | null = null;
  let inlinePanelRows = 0;
  let inlineFrameColumns = { columns: 80, rows: 24 };
  let inlineActive = false;
  let inlineOutputRows = 0;
  const inlinePinHistory = new InlinePinHistory();
  let inlineHistoryInitialized = false;
  // Rows committed to Herdr's scrollback while pins show, so a pending
  // message the operator scrolls past natively stops pinning.
  const nativeScrollLedger = new NativeScrollLedger();
  // While the operator browses Herdr scrollback, chat writes nothing to the
  // pane except one repaint dropping the unread bar: no commits. Herdr returns a pane to the bottom on any
  // key, and the scroll event that follows brings the frame up to date.
  let nativeAway = false;
  let inlineNeedsRebuild = false;
  let inlineVisibleFloor = 0;
  const inlineReceiptRows = new Map<number, number>();
  const inlineHumanRows = new Map<number, number>();
  // Erase with the geometry the panel was drawn at: after a resize the current
  // width would compute the wrong row count and strand a stale copy.
  const eraseComposer = () => {
    if (!inlineFrame) return;
    const up = Math.min(
      inlineFrameColumns.rows - 1,
      inlineCursorRow(inlineFrame, inlineFrameColumns.columns)
    );
    output.write(`\r${up > 0 ? `\u001b[${up}A` : ""}\u001b[J`);
    inlineFrame = null;
  };
  const syncMouse = () => {
    // Mouse reporting captures the entire terminal, including wheel and drag.
    // Pending pins must never silently disable native scrollback or selection.
    const active = options.mouse === true;
    if (active === mouseActive || !terminal || externalEditorActive) return;
    output.write(active ? "\u001b[?1000h\u001b[?1006h" : "\u001b[?1000l\u001b[?1006l");
    mouseActive = active;
  };
  const topViewportInput = () => {
    const draft = editor?.draft ?? { line: "", cursor: 0 };
    return {
      room_path: joined.canonical_path, room_keeper: roomKeeperBadge(), room_strip: roomStrip, panel: rolesPanelLines(), attention: viewAttention(), release: releaseStatus, transcript, format: formatContext(),
      status: { members, owner, owner_since: ownerSince, reserved_for: reservedFor, now: new Date(), interrupt_statuses: interruptStatuses(), lost_members: lostMembers, busy_members: busyMembers(), lifecycle: lifecycleFooter() },
      draft, draft_bytes: draftByteUsage(draft.line), hint: currentHint(), completions: editor?.completionVisible && unreadReview === null ? completionsFor(draft) : [],
      completion_index: editor?.completionIndex ?? 0, ...dimensions()
    };
  };
  const drawTopViewport = () => {
    const size = dimensions();
    const input = topViewportInput();
    const context = input.format;
    const all = transcript.historyRows(Math.max(1, size.columns - 1), context);
    if (!inlineHistoryInitialized) {
      const footer = renderInlinePanel({ ...input, attention: undefined });
      inlinePinHistory.observe(all, Math.max(0, all.length - (size.rows - footer.lines.length)));
      inlineHistoryInitialized = true;
    }
    if (nativeAway) { inlineNeedsRebuild = true; return; }
    const frame = renderInlineTopPanel(input);
    const evicted = unreadReview === null ? inlinePinHistory.evict(all, frame.history_top ?? 0) : [];
    const history = evicted.map(entry => entry.text);
    nativeScrollLedger.commit(evicted.map(entry => transcript.eventSeqForRow(entry.row)));
    // An unchanged frame is already on screen, so a visit it shows is complete.
    if (!history.length && inlineFrame?.inline_top && JSON.stringify(frame) === JSON.stringify(inlineFrame)) { completeUnreadVisit(frame); syncVisibleRead(); return; }
    output.write("\u001b[?2026h" + appendNativeHistory(history, size.rows) + "\u001b[H\u001b[J" + frame.lines.join("\r\n") +
      `\u001b[${frame.cursor.row + 1};${frame.cursor.col + 1}H\u001b[?2026l`);
    inlineFrame = frame;
    inlineFrameColumns = size;
    inlinePanelRows = 0;
    inlineReceiptRows.clear();
    inlineHumanRows.clear();
    visibleAttention = new Set([...(frame.attention ?? []), ...(frame.human_messages ?? [])].map(hit => hit.event_seq));
    syncMouse();
    completeUnreadVisit(frame);
    syncVisibleRead();
  };
  const freezeInlineHistory = () => {
    transcript.setOutputBuffered(true);
    if (inlineHistoryInitialized) return;
    // Capture what was already printed before buffering any new events.
    // Initializing from the later catch-up tail would silently skip them.
    const size = dimensions();
    const all = transcript.historyRows(Math.max(1, size.columns - 1), formatContext());
    const bodyHeight = Math.max(0, size.rows - (inlineFrame?.lines.length ?? 0));
    inlinePinHistory.observe(all, Math.max(0, all.length - bodyHeight));
    inlineHistoryInitialized = true;
  };
  // A repaint from home adds no scrollback, so it leaves the operator's place.
  const paintBrowsingFrame = () => {
    const frame = inlineFrame && inlineBrowsingFrame(inlineFrame);
    if (!frame) return;
    output.write("\u001b[?2026h\u001b[H\u001b[J" + frame.lines.join("\r\n") +
      `\u001b[${frame.cursor.row + 1};${frame.cursor.col + 1}H\u001b[?2026l`);
    inlineFrame = frame;
    // The bar has to come back on return, even with nothing left unread.
    inlineNeedsRebuild = true;
  };
  const resumeInlineTail = () => {
    const buffered = inlineNeedsRebuild;
    inlineNeedsRebuild = false;
    if (buffered && inlineHistoryInitialized) {
      // Evict every row after the frozen frontier, even if the last pending
      // message was acknowledged elsewhere while we were browsing.
      drawTopViewport();
      if (attention.total === 0) onResize();
    } else if (attention.total > 0) drawComposer();
    else onResize();
    transcript.setOutputBuffered(false);
  };
  // The top viewport repaints from home, so the transcript stops flowing into
  // native scrollback. Enter it only once an unread message has left the
  // screen (the bar has something to point at) or a review is open, and stay
  // until nothing is unread so the view does not flap at the edge.
  let inlineTopActive = false;
  const inlineTopMode = () => {
    if (unreadReview !== null) return true;
    if (!attention.total) return inlineTopActive = false;
    if (inlineTopActive) return true;
    const floor = Math.max(inlineVisibleFloor, inlineOutputRows + inlinePanelRows - dimensions().rows);
    const visible = new Set([...inlineHumanRows].filter(([row]) => row >= floor && row < inlineOutputRows).map(([, seq]) => seq));
    return inlineTopActive = attention.messages.some(event => !visible.has(event.event_seq));
  };
  const drawComposer = () => {
    if (!inline || closed || externalEditorActive) return;
    if (nativeAway) { inlineNeedsRebuild = true; return; }
    if (inlineTopMode()) { drawTopViewport(); return; }
    inlineHistoryInitialized = false;
    nativeScrollLedger.reset();
    const draft = editor?.draft ?? { line: "", cursor: 0 };
    const frame = resolveAttentionFrame(attention, pins => {
      const frame = renderInlinePanel({
        room_path: joined.canonical_path, room_keeper: roomKeeperBadge(), room_strip: roomStrip, panel: rolesPanelLines(), attention: pins, release: releaseStatus, transcript, format: formatContext(),
        status: { members, owner, owner_since: ownerSince, reserved_for: reservedFor, now: new Date(),
          interrupt_statuses: interruptStatuses(), lost_members: lostMembers, busy_members: busyMembers(), lifecycle: lifecycleFooter() },
        draft, draft_bytes: draftByteUsage(draft.line), hint: currentHint(),
        completions: editor?.completionVisible && unreadReview === null ? completionsFor(draft) : [],
        completion_index: editor?.completionIndex ?? 0,
        ...dimensions()
      });
      const floor = Math.max(inlineVisibleFloor,
        inlineOutputRows + Math.max(inlinePanelRows, frame.lines.length) - dimensions().rows);
      return { frame, visible: [...inlineHumanRows].filter(([row]) => row >= floor && row < inlineOutputRows).map(([, seq]) => seq) };
    });
    // A modal may scroll the normal screen as it grows. Keep its bottom
    // anchored when it shrinks; subsequent transcript output reclaims the gap.
    inlinePanelRows = Math.max(inlinePanelRows, frame.lines.length);
    const padding = inlinePanelRows - frame.lines.length;
    if (padding) {
      frame.lines.unshift(...Array<string>(padding).fill(""));
      frame.cursor.row += padding;
      for (const hit of frame.attention ?? []) hit.row += padding;
    }
    if (inlineFrame && JSON.stringify(inlineFrame) === JSON.stringify(frame)) return;
    output.write("\u001b[?2026h");
    eraseComposer();
    output.write(frame.lines.join("\r\n"));
    inlineFrame = frame;
    visibleAttention = new Set([...(frame.attention ?? []), ...(frame.human_messages ?? [])].map(hit => hit.event_seq));
    inlineFrameColumns = dimensions();
    inlineVisibleFloor = Math.max(inlineVisibleFloor, inlineOutputRows + frame.lines.length - dimensions().rows);
    for (const [seq, row] of inlineReceiptRows) if (row < inlineVisibleFloor) inlineReceiptRows.delete(seq);
    for (const row of inlineHumanRows.keys()) if (row < inlineVisibleFloor) inlineHumanRows.delete(row);
    for (const seq of inlineHumanRows.values()) visibleAttention.add(seq);
    const up = frame.lines.length - 1 - frame.cursor.row;
    output.write(`\r${up > 0 ? `\u001b[${up}A` : ""}${frame.cursor.col > 0 ? `\u001b[${frame.cursor.col}C` : ""}\u001b[?2026l`);
    syncMouse();
    syncVisibleRead();
  };
  // Inline output must not land on top of the composer: erase it, print the
  // line, then redraw the draft underneath.
  const writeInline = (text: string) => {
    if (externalEditorActive) { deferredInline.push(text); return; }
    if (nativeAway) { inlineNeedsRebuild = true; return; }
    if (inlineTopMode()) { drawTopViewport(); return; }
    eraseComposer();
    const lines = text.split(/\r?\n/).flatMap(line => wrapStyledLine(line, Math.max(1, dimensions().columns - 1)));
    output.write(lines.join("\r\n") + "\r\n");
    inlineOutputRows += lines.length;
    inlinePanelRows = Math.max(0, inlinePanelRows - lines.length);
    drawComposer();
  };
  const redraw = () => {
    if (externalEditorActive) return;
    if (inline) { drawComposer(); return; }
    if (!fullscreen || closed || frameTimer) return;
    frameTimer = setTimeout(() => {
      frameTimer = null;
      if (closed || !screenActive || externalEditorActive) return;
      try {
        syncMouse();
        const frame = renderChatScreen({
          room_path: joined.canonical_path,
          room_keeper: roomKeeperBadge(),
          room_strip: roomStrip, panel: rolesPanelLines(), attention: viewAttention(),
          release: releaseStatus,
          transcript,
          format: formatContext(),
          status: {
            members,
            owner,
            owner_since: ownerSince,
            reserved_for: reservedFor,
            now: new Date(),
            interrupt_statuses: interruptStatuses(),
            lost_members: lostMembers,
            busy_members: busyMembers(),
            lifecycle: lifecycleFooter()
          },
          draft: editor?.draft ?? { line: "", cursor: 0 },
          draft_bytes: draftByteUsage(editor?.draft.line ?? ""),
          hint: currentHint(),
          completions: editor?.completionVisible && unreadReview === null ? completionsFor(editor.draft) : [],
          completion_index: editor?.completionIndex ?? 0,
          ...dimensions()
        });
        visibleAttention = new Set([...(frame.attention ?? []), ...(frame.human_messages ?? [])].map(hit => hit.event_seq));
        output.write(diffChatFrame(previousFrame, frame));
        previousFrame = frame;
        completeUnreadVisit(frame);
        syncVisibleRead();
      } catch (error) {
        failure = error;
        stop();
      }
    }, 16);
  };
  const print = (text: string, kind?: ChatNoticeKind | "message"): number | null => {
    if (terminal && kind !== "message") text = formatChatNotice(text, options.color, terminalColorMode(), kind);
    if (inline) {
      transcript.appendNotice(text);
      writeInline(text);
      return null;
    }
    if (fullscreen) {
      const id = transcript.appendNotice(text);
      redraw();
      return id;
    }
    output.write(`${text}\n`);
    return null;
  };
  // Receipts belong to event IDs, never to the latest send or the room footer.
  const awaitingReceipt = new Map<number, Set<string>>();
  let lastReceiptCheck = 0;
  const trackReceipt = (eventSeq: number, agent: string) => {
    awaitingReceipt.set(eventSeq, (awaitingReceipt.get(eventSeq) ?? new Set<string>()).add(agent));
    while (awaitingReceipt.size > MAX_AWAITED_RECEIPTS) {
      awaitingReceipt.delete(awaitingReceipt.keys().next().value!);
    }
  };
  const setDelivery = (seq: number, agent: string, state: string) => {
    rememberDelivery(seq, agent, state);
    transcript.invalidate();
    if (inline && nativeAway) { inlineNeedsRebuild = true; return; }
    if (inline && inlineTopMode()) { redraw(); return; }
    const row = inlineReceiptRows.get(seq);
    const event = trackedEvents.get(seq);
    const header = event ? render(event)?.split("\n")[0] : undefined;
    if (inline && !externalEditorActive && row !== undefined && row >= inlineVisibleFloor && header !== undefined) {
      // Only repaint rows still on the live terminal screen. Cursor movement
      // cannot rewrite native scrollback. Saved history reads durable receipts.
      // Icons are one cell wide, so the header wraps to the same rows as before.
      const rows = wrapStyledLine(header, Math.max(1, dimensions().columns - 1));
      output.write("\u001b[?2026h");
      eraseComposer();
      const up = inlineOutputRows - row;
      const down = up - rows.length + 1;
      // CSI 0 B still moves one row, so never emit a zero-length move.
      output.write(`\r\u001b[${up}A${rows.map((text) => `\u001b[2K${text}`).join("\r\n")}\r${down > 0 ? `\u001b[${down}B` : ""}`);
      drawComposer();
      output.write("\u001b[?2026l");
    } else redraw();
  };
  const checkReceipts = () => {
    if (awaitingReceipt.size === 0 || Date.now() - lastReceiptCheck < RECEIPT_POLL_MS) return;
    lastReceiptCheck = Date.now();
    const seqs = [...awaitingReceipt.keys()];
    const receipts = [];
    for (let start = 0; start < seqs.length; start += RECEIPT_BATCH) {
      receipts.push(...runtime.commands.getMessageReceipts({ room_id: roomId, event_seqs: seqs.slice(start, start + RECEIPT_BATCH) }));
    }
    for (const receipt of receipts) {
      const pending = awaitingReceipt.get(receipt.event_seq);
      if (!pending?.delete(receipt.agent_id)) continue;
      if (pending.size === 0) awaitingReceipt.delete(receipt.event_seq);
      setDelivery(receipt.event_seq, receipt.agent_id, "delivered");
      if (!terminal) print(`${sanitizeChatText(nameOf(receipt.agent_id))}: delivered`);
    }
  };
  const reportRoomClosed = () => {
    exitReason = "tt chat: the room has closed.";
    if (!fullscreen) print("The room has closed.");
  };
  const restore = () => {
    chatLinks?.close();
    chatLinks = undefined;
    nativeScroll?.close();
    nativeScroll = undefined;
    editor?.close();
    if (inlineActive) {
      eraseComposer();
      output.write("\u001b[?2026l\u001b[?2004l\u001b[?1004l\u001b[?1000l\u001b[?1006l" + ENHANCED_KEYS_OFF);
      inlineActive = false;
    }
    if (!screenActive) return;
    screenActive = false;
    output.write(
      "\u001b[?2026l\u001b[?1000l\u001b[?1006l\u001b[?1004l\u001b[?2004l" + ENHANCED_KEYS_OFF + "\u001b[?1049l\u001b[?25h"
    );
  };
  const stop = () => {
    inviteAbort.abort();
    if (closed && !screenActive && !inlineActive && !rl) return;
    closed = true;
    if (frameTimer) clearTimeout(frameTimer);
    frameTimer = null;
    rl?.close();
    rl = null;
    restore();
  };
  const onResize = () => {
    if (externalEditorActive) return;
    // Herdr may rewrap scrollback; committed rows no longer map one to one.
    nativeScrollLedger.reset();
    if (inline && nativeAway) { inlineNeedsRebuild = true; return; }
    if (inline && inlineTopMode()) {
      editor?.resize(dimensions().columns - 1);
      drawTopViewport();
      return;
    }
    inlineHistoryInitialized = false;
    // Reflow invalidates physical row anchors; never overwrite a different
    // message using coordinates recorded at the old width.
    inlineReceiptRows.clear();
    inlineHumanRows.clear();
    inlineOutputRows = 0;
    inlineVisibleFloor = 0;
    // Reflow can move rows both before and after the editor cursor. Rebuild
    // the visible tail from the model instead of guessing a cursor-up distance.
    // Home + ED0 clears only the active area; ED2 may push it into scrollback
    // in some terminals, and ED3 would erase history.
    if (inline) {
      inlineFrame = null;
      inlinePanelRows = 0;
      editor?.resize(dimensions().columns - 1);
      const draft = editor?.draft ?? { line: "", cursor: 0 };
      const panel = resolveAttentionFrame(attention, pins => {
        const frame = renderInlinePanel({ room_path: joined.canonical_path, room_keeper: roomKeeperBadge(), room_strip: roomStrip, panel: rolesPanelLines(), attention: pins, release: releaseStatus, transcript, format: formatContext(),
        status: { members, owner, owner_since: ownerSince, reserved_for: reservedFor, now: new Date(),
          interrupt_statuses: interruptStatuses(), lost_members: lostMembers, busy_members: busyMembers(), lifecycle: lifecycleFooter() },
        draft, draft_bytes: draftByteUsage(draft.line), hint: currentHint(), completions: editor?.completionVisible && unreadReview === null ? completionsFor(draft) : [],
        completion_index: editor?.completionIndex ?? 0, ...dimensions() });
        const height = Math.max(0, dimensions().rows - frame.lines.length);
        return { frame, visible: transcript.humanMessageRows(height, Math.max(1, dimensions().columns - 1), formatContext()).map(hit => hit.event_seq) };
      });
      const tailHeight = Math.max(0, dimensions().rows - panel.lines.length);
      const bodyRows = transcript.historyRows(Math.max(1, dimensions().columns - 1), formatContext());
      const tail = bodyRows.slice(Math.max(0, bodyRows.length - tailHeight)).map(row => inlinePinHistory.visible(row));
      while (tail.length < tailHeight) tail.unshift("");
      output.write("\u001b[?2026h\u001b[H\u001b[J");
      if (tail.length) output.write(tail.join("\r\n") + "\r\n");
      inlineOutputRows = tail.length;
      for (const hit of transcript.humanMessageRows(tailHeight, Math.max(1, dimensions().columns - 1), formatContext())) {
        if (tail[hit.row]) inlineHumanRows.set(hit.row, hit.event_seq);
      }
      for (const [seq, row] of transcript.receiptRows(tailHeight, Math.max(1, dimensions().columns - 1), formatContext())) {
        if (tail[row]) inlineReceiptRows.set(seq, row);
      }
      drawComposer();
      output.write("\u001b[?2026l");
      return;
    }
    editor?.resize(dimensions().columns - 1);
    previousFrame = null;
    redraw();
  };

  // getRoomState is a read RPC that also refreshes this observer's presence
  // when touchPresence is set, keeping it addressable by agents replying with `tt msg send`.
  const refreshMembers = (touchPresence = false) => {
    const state = runtime.commands.getRoomState({
      room_id: roomId,
      agent_id: selfId,
      process_metadata: identity.process_metadata,
      read_only: !touchPresence
    });
    members = state.members;
    keeper = state.keeper;
    keeperStatus = runtime.commands.getRoomKeeper(roomId);
    overdueBlockers = runtime.commands.listOverdueBlockers(identity, {
      room_id: roomId,
      is_operator: isOperator,
      include_active_waits: true
    });
    downProgress = runtime.commands.getRoomDown(roomId);
    lostMembers = state.lost_members ?? [];
    if ((state.room.owner ?? null) !== owner) {
      ownerSince = null;
    }
    owner = state.room.owner ?? null;
    reservedFor = state.room.reserved_for ?? null;
    const inviterIds = members
      .map((member) => member.invited_by)
      .filter((id): id is string => Boolean(id));
    const displayNames = new Map<string, string>();
    for (const id of inviterIds) {
      if (id.startsWith("human:")) {
        const user = id.split(":")[1];
        if (user) displayNames.set(id, user);
      }
    }
    const shutdownIds = (downProgress?.members ?? []).map(member => {
      const label = member.identity?.display_name ?? (member.agent_id.startsWith("human:") ? member.agent_id.split(":")[1] : null);
      if (label) displayNames.set(member.agent_id, label);
      return member.agent_id;
    });
    for (const member of members) {
      if (member.agent_id.startsWith("human:") && member.display_name) {
        displayNames.set(member.agent_id, member.display_name);
      }
    }
    nameOf = buildNameResolver(
      [...members.map((member) => member.agent_id), ...lostMembers.map((member) => member.agent_id), ...inviterIds, ...shutdownIds, selfId],
      selfId,
      displayNames
    );
    const signature = JSON.stringify(
      members
        .map((member) => ({
          id: member.agent_id,
          name: member.agent_id.startsWith("human:")
            ? member.display_name
            : null
        }))
        .sort((left, right) => left.id.localeCompare(right.id))
    );
    if (signature !== namesSignature) {
      namesSignature = signature;
      transcript.invalidate();
    }
    if (touchPresence) lastPresenceRefresh = Date.now();
  };

  const render = (event: RoomEvent) => formatChatEvent(event, formatContext());

  const hydrateReceipts = (events: RoomEvent[]) => {
    const seqs = events.filter(event => event.event_type === "message_sent" && event.from_agent_id?.startsWith("human:"))
      .map(event => event.event_seq);
    for (let start = 0; start < seqs.length; start += RECEIPT_BATCH) {
      for (const receipt of runtime.commands.getMessageReceipts({ room_id: roomId, event_seqs: seqs.slice(start, start + RECEIPT_BATCH) })) {
        rememberDelivery(receipt.event_seq, receipt.agent_id, "delivered");
      }
    }
    if (seqs.length) transcript.invalidate();
  };

  // Use the rendered review body, including its bar and footer, for every
  // jump. Recompute after resize or draft changes instead of keeping the
  // height from the first visit.
  const reviewTranscriptHeight = () => {
    const input = topViewportInput();
    return Math.max(1, inline ? inlineTopTranscriptHeight(input)
      : chatTranscriptHeight(input) - renderAttention(input.attention, Math.max(1, input.columns - 1), input.rows, input.format).lines.length);
  };
  const scrollHistory = (amount: number) => {
    const { columns, rows } = dimensions();
    const draft = editor?.draft ?? { line: "", cursor: 0 };
    const height = unreadReview !== null ? reviewTranscriptHeight()
      : inline ? inlineTopTranscriptHeight(topViewportInput())
      : chatTranscriptHeight({ draft, columns, rows, room_path: joined.canonical_path });
    if (!height) return;
    if (transcript.following && transcript.oldestEventSeq !== undefined) {
      historyCursor = transcript.oldestEventSeq;
      historyExhausted = false;
    }
    if (amount < 0 && !historyExhausted && transcript.needsEarlier(amount, height, columns - 1, formatContext())) {
      // Skip pages containing only hidden system events, but bound the work
      // per keystroke. A later upward scroll continues from the saved cursor.
      for (let page = 0; page < 10 && !historyExhausted; page++) {
        const earlier = runtime.commands.getRecentRoomEvents({
          room_id: roomId, limit: 100, before_event_seq: historyCursor,
          event_types: showTurnEvents ? undefined : CONVERSATION_EVENTS
        });
        if (earlier.length === 0) { historyExhausted = true; break; }
        historyCursor = earlier[0].event_seq;
        historyExhausted = earlier.length < 100;
        hydrateReceipts(earlier);
        const visible = earlier.filter((event) => render(event) !== null);
        observeMembershipNames(visible);
        transcript.prependEvents(visible, height, columns - 1, formatContext());
        if (visible.length) break;
      }
    }
    transcript.scrollBy(amount, height, columns - 1, formatContext(), unreadReview === null);
    acknowledgeTraversed();
    redraw();
  };

  const coloredName = (agentId: string) =>
    formatChatAgent(
      {
        self_agent_id: selfId,
        name_of: nameOf,
        color: options.color,
        color_mode: terminalColorMode(),
        show_turn_events: showTurnEvents
      },
      agentId
    );

  const describeKeeper = () => {
    const current = keeperStatus ?? keeper;
    const overdueLines = overdueBlockers.map((item) => {
      const reason = item.explicit_wait?.reason ? ` — ${sanitizeChatText(item.explicit_wait.reason)}` : "";
      return `  ${item.blocker_id} · open ${item.age_label} · ${item.state_label}${reason} · /blockers · /resolve ${item.blocker_id} <answer>`;
    });
    if (!current) {
      if (overdueLines.length === 0) return "No keeper designated.";
      return [
        `No keeper designated · ${overdueLines.length} overdue ${overdueLines.length === 1 ? "blocker" : "blockers"} · /blockers · /keeper set <alias>`,
        ...overdueLines
      ].join("\n");
    }
    const recoverable = keeperStatus?.recoverable_failed ?? 0;
    const manual = keeperStatus?.manual_failed ?? 0;
    const legacy = keeperStatus?.legacy_failed ?? 0;
    const inFlight = keeperStatus?.in_flight_unknown ?? 0;
    const overdueCount = overdueBlockers.filter((entry) => entry.state !== "waiting_for_operator").length;
    const bits = [
      current.reachable ? "live" : "unverified",
      recoverable > 0 ? `${recoverable} recoverable` : "",
      manual > 0
        ? `${manual} manual review${legacy > 0 ? ` (${legacy} pre-upgrade)` : ""}`
        : "",
      inFlight > 0 ? `${inFlight} in-flight` : "",
      overdueCount > 0 ? `${overdueCount} overdue ${overdueCount === 1 ? "blocker" : "blockers"}` : "",
      (recoverable > 0 || manual > 0) && keeperStatus?.failed_error
        ? `latest: ${sanitizeChatText(keeperStatus.failed_error)}`
        : ""
    ].filter(Boolean);
    const nav = [
      !current.reachable || recoverable > 0 || manual > 0 || inFlight > 0 ? "/keeper" : "",
      overdueLines.length > 0 ? "/blockers" : "",
      manual > 0 || inFlight > 0 ? "/goals" : ""
    ].filter(Boolean);
    const headline = `Keeper: ${sanitizeChatText(current.alias)} (${sanitizeChatText(current.agent_id)}, ${bits.join(", ")})${nav.length ? ` · ${nav.join(" · ")}` : ""}`;
    return overdueLines.length ? [headline, ...overdueLines].join("\n") : headline;
  };

  const describeRoom = () => {
    const others = members.filter((member) => member.agent_id !== selfId);
    const present = others.filter((member) => member.process_liveness !== "gone");
    const ended = others.filter((member) => member.process_liveness === "gone");
    const joinedHeadless = new Set(headless.workers.map((worker) => worker.agent_id).filter(Boolean));
    const who =
      present.length > 0
        ? present.map((member) => {
            const tags = [
              joinedHeadless.has(member.agent_id) ? "headless" : null,
              member.invited_by ? `invited by ${sanitizeChatText(nameOf(member.invited_by))}` : null
            ].filter((tag): tag is string => tag !== null);
            return coloredName(member.agent_id) + (tags.length > 0 ? ` (${tags.join(", ")})` : "");
          }).join(", ")
        : "no agents yet";
    const stick = owner
      ? `${coloredName(owner)} has the stick`
      : "nobody has the stick";
    const endedNote =
      ended.length > 0
        ? ` · ended: ${ended.map((member) => coloredName(member.agent_id)).join(", ")}`
        : "";
    const lost = describeLostMembers(lostMembers.filter((member) => member.agent_id !== selfId),
      (agentId) => coloredName(agentId), new Date());
    const shutdown = roomDownStatusLine(downProgress) && downProgress ? formatRoomDown(downProgress, nameOf).join("\n") : "";
    const membership = downProgress?.phase === "down" && present.length === 0
      ? "Room is down. Live membership is cleared. Type /up to reopen." : `In the room: ${who} · ${stick}${endedNote}`;
    const move = runtime.commands.getRoomMove(roomId);
    const moveLine = move ? `${move.completed_at ? "Moved to" : "Moving to"} ${sanitizeChatText(move.destination_path)} · /rooms` : "";
    return [membership, keeper || overdueBlockers.length > 0 ? describeKeeper() : "", lost, shutdown, moveLine].filter(Boolean).join("\n");
  };

  // This room's server workers, joined or not, each with its state and the
  // command that unblocks it.
  const describeHeadless = (): string[] => {
    const here = headlessInRoom(joined);
    const elsewhere = blockedElsewhere(here);
    const hasBusy = here.some((worker) => worker.state === "working" || worker.state === "denying a prompt");
    return [
      ...(here.length ? ["Headless workers here (tt server):",
        ...headlessWhoLines(here, (id) => nameOf(id), new Date()).map((line) => `  ${sanitizeChatText(line)}`),
        "  In a shell, use tt server turn <worker> or tt server watch <worker> (operator or keeper).",
        "  Steer with /worker steer <worker> [--interrupt] <text>; opt-in stall interrupt with /worker stall-interrupt <worker> on|off.",
        ...(hasBusy ? ["  Interrupt a busy worker with /worker interrupt <worker> [reason], or Esc on an empty draft."] : [])] : []),
      ...(elsewhere ? [`${elsewhere} headless blocked in other rooms · /rooms`] : []),
      ...(headless.notice ? [sanitizeChatText(headless.notice)] : []),
      // Which build the server runs and how the last update from the portal went; the portal alone starts one.
      ...updateStatusLines(readUpdateStatus(resolveDataDir())).map((line) => sanitizeChatText(line))
    ];
  };

  const refreshHeadless = (force = false): boolean => {
    const nowMs = Date.now();
    if (!force && nowMs - lastHeadlessRefresh < HEADLESS_REFRESH_MS) return false;
    lastHeadlessRefresh = nowMs;
    const fingerprint = headlessRefreshFingerprint();
    if (!force && lastHeadlessFullRefresh > 0 && fingerprint !== null && fingerprint === lastHeadlessFingerprint) {
      const hasActiveWork = headless.workers.some((worker) =>
        worker.state === "working" || worker.state === "denying a prompt" ||
        worker.state === "starting" || worker.state === "restarting" || worker.queued_inputs > 0);
      const recheckMs = hasActiveWork ? STATUS_REFRESH_MS : HEADLESS_IDLE_RECHECK_MS;
      if (nowMs - lastHeadlessFullRefresh < recheckMs) return false;
    }
    let snapshot: ServerSnapshot;
    try { snapshot = readServerSnapshot(resolveDataDir()); }
    catch { snapshot = { kind: "unavailable", reason: "state" }; }
    lastHeadlessFullRefresh = nowMs;
    lastHeadlessFingerprint = snapshot.kind === "unavailable" ? null : fingerprint;
    headless = routeHeadlessWorkers(snapshot, headlessLookups);
    const here = headlessInRoom(joined);
    for (const line of headlessTransitions(headlessHere, here)) print(sanitizeChatText(line));
    headlessHere = new Map(here.map((worker) => [worker.worker_id, worker]));
    const elsewhere = blockedElsewhere(here);
    const warn = themeStyle("warn", terminalColorMode());
    const next = headlessMarker(headlessCounts(here).blocked, elsewhere)
      .map((form) => paintStyle(options.color, warn, sanitizeChatText(form)));
    const changed = next.join("\n") !== headlessMarkerForms.join("\n");
    headlessMarkerForms = next;
    if (changed) composeStrip();
    const busySignature = [...headlessBusyMembers(here).entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, info]) => `${id}:${info.label ?? ""}:${info.since ?? ""}:${info.queued}`)
      .join("\n");
    const busyChanged = busySignature !== lastBusySignature;
    lastBusySignature = busySignature;
    return changed || busyChanged;
  };

  // One line when someone raises or withdraws a blocker in this room, so a new
  // decision request shows up in the conversation, not only as a header count.
  // A resolution needs no line here: its own message carries `resolves B#`.
  let knownBlockers: Set<string> | null = null;
  const blockerLine = (text: string | null) => {
    const line = sanitizeChatText(text ?? "").split("\n")[0].replace(/\s+/g, " ").trim();
    return line.length > 120 ? `${line.slice(0, 119)}…` : line;
  };
  // `quiet` takes the first snapshot without lines. `own` is a change this
  // console just printed itself; every other change since the last look is
  // still announced.
  const announceBlockers = (options: { quiet?: boolean; own?: string } = {}) => {
    const open = runtime.commands.listBlockers({ room_id: roomId });
    const current = new Set(open.map((blocker) => blocker.blocker_id));
    if (knownBlockers && !options.quiet) {
      for (const blocker of open) {
        if (!knownBlockers.has(blocker.blocker_id) && blocker.blocker_id !== options.own) {
          print(`${sanitizeChatText(nameOf(blocker.author_agent_id))} raised ${blocker.blocker_id}: ${blockerLine(blocker.body)} · /blockers`);
        }
      }
      const gone = [...knownBlockers].filter((id) => !current.has(id) && id !== options.own);
      if (gone.length) {
        const history = new Map(runtime.commands.listBlockers({ room_id: roomId, all: true })
          .map((blocker) => [blocker.blocker_id, blocker]));
        for (const id of gone) {
          const blocker = history.get(id);
          if (!blocker || blocker.resolution_event_seq !== null) continue;
          print(`${id} withdrawn by ${sanitizeChatText(nameOf(blocker.closed_by_agent_id ?? "unknown"))}: ${blockerLine(blocker.withdrawal_reason)}`);
        }
      }
    }
    knownBlockers = current;
  };

  const send = (to: string[], body: string, interrupt: boolean) => {
    // No mention, or @everyone, is one room message that reaches every agent.
    // Named mentions narrow it: one name is a directed message, several share
    // a single message listing them. Nothing is ever sent once per agent.
    let route: { to_agent_id?: string; to_agent_ids?: string[] } = {};
    if (to.length > 0 && !to.some((selector) => EVERYONE_SELECTORS.includes(selector))) {
      refreshMembers();
      let resolved = resolveChatRecipients(to, members, selfId);
      if ("error" in resolved) {
        // A lost member still receives: the room holds the message for it.
        const unmatched = resolved.unmatched;
        const lost = unmatched.map((selector) => lostMembers.filter((member) =>
          member.agent_id.toLowerCase().startsWith(selector) ||
          nameOf(member.agent_id).toLowerCase().startsWith(selector)));
        if (lost.every((matches) => matches.length === 1)) {
          const rest = to.filter((selector) => !unmatched.includes(selector));
          const others = rest.length ? resolveChatRecipients(rest, members, selfId) : { agent_ids: [] };
          if (!("error" in others)) {
            resolved = { agent_ids: [...new Set([...others.agent_ids, ...lost.map((matches) => matches[0].agent_id)])] };
          }
        }
      }
      if ("error" in resolved) {
        const departed = [...departedAgents].filter((agentId) =>
          resolved.unmatched.some(
            (selector) =>
              agentId.toLowerCase().startsWith(selector) ||
              nameOf(agentId).toLowerCase().startsWith(selector)
          )
        );
        print(
          departed.length > 0
            ? `! ${sanitizeChatText(departed.map((agentId) => nameOf(agentId)).join(", "))} left the room and can't receive messages until it rejoins.`
            : `! ${sanitizeChatText(resolved.error)}`
        );
        return;
      }
      route = resolved.agent_ids.length === 1
        ? { to_agent_id: resolved.agent_ids[0] }
        : { to_agent_ids: resolved.agent_ids };
    }
    redraw();
    const outgoing = images.take(body);
    if (Buffer.byteLength(outgoing.body, "utf8") > MAX_MESSAGE_BODY_BYTES) {
      print(`! Message body exceeds ${MAX_MESSAGE_BODY_BYTES} bytes.`);
      return;
    }
    void runtime.commands.sendMessageAndWake(identity, {
      room_id: roomId,
      body: outgoing.body,
      ...(outgoing.attachments.length ? { attachments: outgoing.attachments } : {}),
      ...route,
      delivery_hint: interrupt ? "interrupt" : "normal"
    }, (delivery, sent) => {
      if (closed) return;
      const received = runtime.commands.getMessageReceipts({ room_id: roomId, event_seqs: [sent.event_seq] })
        .some((receipt) => receipt.agent_id === delivery.agent_id);
      const state = received ? "delivered" : describeChatDelivery(delivery);
      setDelivery(sent.event_seq, delivery.agent_id, state);
      if (!terminal) print(`${sanitizeChatText(nameOf(delivery.agent_id))}: ${state}`);
      if (!received) trackReceipt(sent.event_seq, delivery.agent_id);
    })
    .then((sent) => {
      if (closed) return;
      for (const held of sent.held ?? []) print(`· ${sanitizeChatText(describeHeldRecipient(nameOf(held.agent_id), held))}`);
    })
    .catch(() => { if (!closed) print("! Message delivery could not be confirmed."); });
  };

  const refreshAttention = (force = true) => {
    if (!selfId.startsWith("human:")) return;
    const stamp = roomDbStamp();
    if (!force && stamp !== null && stamp === lastAttentionStamp) return;
    const next = runtime.commands.getHumanAttention({ room_id: roomId, human_id: selfId });
    lastAttentionStamp = stamp;
    const changed = next.total !== attention.total || next.messages.map(event => event.event_seq).join(",") !== attention.messages.map(event => event.event_seq).join(",");
    const acknowledgementsChanged = next.acknowledged.join(",") !== [...humanAcknowledged].join(",");
    if (unreadReview !== null) {
      const previous = new Set(attention.messages.map(event => event.event_seq));
      for (const event of next.messages) if (!previous.has(event.event_seq)) unreadReview.push(event.event_seq);
    }
    attention = next;
    humanAcknowledged = new Set(next.acknowledged);
    if (changed || acknowledgementsChanged) {
      transcript.invalidate();
      if (inline) onResize(); else redraw();
      syncMouse();
    }
  };
  const acknowledge = (selector = "") => {
    const parsed = selector.trim().replace(/^#/, "");
    if (parsed && parsed !== "all" && !/^\d+$/.test(parsed)) { print("Use /ack, /ack #message, or /ack all."); return; }
    const targets = parsed === "all" ? attention.messages : parsed ? [{ event_seq: Number(parsed) }]
      : attention.messages.filter(event => visibleAttention.has(event.event_seq));
    // A compact, short-pane header represents the oldest pending message.
    if (!parsed && !targets.length && attention.total) targets.push(...attention.messages.slice(0, 1));
    try {
      for (const target of targets) runtime.commands.acknowledgeHumanMessage(identity, { room_id: roomId, event_seq: target.event_seq });
      // Fetch again so another console's acknowledgements are reflected too.
      refreshAttention();
      if (parsed === "all" && attention.messages.length) acknowledge("all");
    } catch (error) { print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`); }
  };
  // Scrolling the live transcript across a message reads it, durably. A review
  // is excluded: its jumps and browsing leave context rows unread.
  const acknowledgeTraversed = () => {
    if (unreadReview !== null) return;
    for (const event of attention.messages.filter(candidate => transcript.wasManuallyTraversed(candidate.event_seq))) {
      acknowledge(String(event.event_seq));
    }
  };
  const liveVisibleHumanMessages = (): number[] => {
    if (!terminal || closed || !selfId.startsWith("human:") || unreadReview !== null ||
        modalActive() || nativeAway || externalEditorActive) {
      return [];
    }
    const raw = inline
      ? inlineFrame?.inline_top
        ? (inlineFrame.human_messages ?? []).map(hit => hit.event_seq)
        : [...new Set(inlineHumanRows.values())]
      : (previousFrame?.human_messages ?? []).map(hit => hit.event_seq);
    return raw.filter(seq => !humanAcknowledged.has(seq));
  };
  const acknowledgeVisibleRead = (seqs: number[]) => {
    if (acknowledgingVisible || !seqs.length || closed || !selfId.startsWith("human:")) return;
    const targets = seqs.filter(seq => attention.messages.some(event => event.event_seq === seq));
    if (!targets.length) return;
    acknowledgingVisible = true;
    try {
      for (const seq of targets) runtime.commands.acknowledgeHumanMessage(identity, { room_id: roomId, event_seq: seq });
      refreshAttention();
    } catch { /* Room closed or already acknowledged; ignore. */ } finally {
      acknowledgingVisible = false;
    }
  };
  const syncVisibleRead = () => {
    if (acknowledgingVisible) return;
    acknowledgeVisibleRead(readTracker.syncVisible(liveVisibleHumanMessages()));
  };
  const onOperatorActivity = () => {
    if (closed || unreadReview !== null) return;
    acknowledgeVisibleRead(readTracker.recordActivity());
    syncVisibleRead();
  };
  const onFocusChange = (focused: boolean) => {
    if (closed) return;
    acknowledgeVisibleRead(readTracker.setFocused(focused));
    if (focused) syncVisibleRead();
  };
  const completeUnreadVisit = (frame: ChatFrame) => {
    const seq = pendingVisit;
    if (seq === undefined || !frame.human_messages?.some(hit => hit.event_seq === seq)) return;
    pendingVisit = undefined;
    // Only a target actually drawn in the viewport is acknowledged. Merely
    // rendering the indicator, searching, or crossing other rows is not read.
    acknowledge(String(seq));
  };
  const closeUnreadReview = () => {
    unreadReview = null;
    pendingVisit = undefined;
    visitedUnread = undefined;
    unreadVisits = 0;
    transcript.invalidate();
    editor?.setModal(null);
    transcript.scrollToBottom();
    if (inline) {
      inlineNeedsRebuild = true;
      resumeInlineTail();
    } else { transcript.setOutputBuffered(false); redraw(); }
  };
  // The bar control skips messages already on screen; Ctrl-G passes
  // includeVisible so every press lands on exactly one message for you.
  const visitUnread = (requested?: number, includeVisible = false): boolean => {
    if (rolesPanel || roomTree || memberMenu || closed || externalEditorActive) return false;
    const opening = unreadReview === null;
    if (opening) {
      readTracker.resetVisible();
      const frame = inline ? inlineFrame : previousFrame;
      const visible = new Set(includeVisible ? [] : frame?.human_messages?.map(hit => hit.event_seq));
      unreadReview = attention.messages.filter(event => !visible.has(event.event_seq) &&
        !transcript.wasManuallyTraversed(event.event_seq)).map(event => event.event_seq).sort((a, b) => a - b);
    }
    const next = attention.messages.filter(event => unreadReview!.includes(event.event_seq))
      .sort((a, b) => a.event_seq - b.event_seq)[0];
    if (!next) { closeUnreadReview(); return false; }
    if (requested !== undefined && requested !== next.event_seq) { if (opening) unreadReview = null; return false; }
    const { columns } = dimensions();
    const height = reviewTranscriptHeight();
    const context = formatContext();
    if (inline) freezeInlineHistory();
    else transcript.setOutputBuffered(true);
    // A missed target may have been trimmed out of the live transcript. Load
    // its bounded original neighbourhood from the archive, never just a copy
    // of its body. No pagination through the entire intervening history.
    if (!transcript.scrollToEvent(next.event_seq, height, columns - 1, context)) {
      const before = runtime.commands.getRecentRoomEvents({ room_id: roomId, before_event_seq: next.event_seq, limit: 20, event_types: CONVERSATION_EVENTS });
      const after = runtime.commands.getRoomEvents({ room_id: roomId, after_event_seq: next.event_seq - 1, limit: 40 });
      const existing = new Set(transcript.historyRows(columns - 1, context).map(row => transcript.eventSeqForRow(row)));
      const events = [...before, ...after].filter(event => event.event_seq > clearedThrough && !existing.has(event.event_seq) && render(event) !== null);
      hydrateReceipts(events);
      observeMembershipNames(events);
      transcript.prependEvents(events, height, columns - 1, context);
      if (!transcript.scrollToEvent(next.event_seq, height, columns - 1, context)) { closeUnreadReview(); return false; }
    }
    visitedUnread = next;
    unreadVisits += 1;
    pendingVisit = next.event_seq;
    transcript.invalidate();
    // Typing, pasting or Enter returns to the composer with the draft; Enter
    // never sends from a review. Only Ctrl-G and the bar move on.
    editor?.setModal(key => {
      if (key === "escape" || key === "enter") closeUnreadReview();
      else if (key === "next_unread") {
        // However the review began, Ctrl-G covers every message still unread
        // for you, including ones on screen that the bar's queue skipped.
        for (const event of attention.messages) if (!unreadReview!.includes(event.event_seq)) unreadReview!.push(event.event_seq);
        visitUnread();
      }
      else if (["up", "down", "page_up", "page_down"].includes(key)) {
        scrollHistory((key === "up" || key === "page_up" ? -1 : 1) * (key.startsWith("page") ? Math.max(1, reviewTranscriptHeight() - 1) : 1));
      }
    }, undefined, true, closeUnreadReview);
    redraw();
    return true;
  };
  // Ctrl-G from the composer: the oldest unread message addressed to this
  // human, one per press, even when it is already on screen. Nothing else in
  // the room is ever a target, and nothing is read until it is drawn.
  const nextUnread = () => {
    if (rolesPanel || roomTree || memberMenu || closed || externalEditorActive) return;
    if (attention.messages.length > 0 && visitUnread(undefined, true)) return;
    hint = "Nothing unread for you";
    hintDraft = editor?.draft.line;
    redraw();
  };
  const onClick = (column: number, row: number) => {
    if (options.mouse === false || column < 1 || column >= dimensions().columns || row < 1 || row > dimensions().rows || rolesPanel || roomTree || memberMenu) return;
    if (!mouseActive) return;
    const frame = inline ? inlineFrame : previousFrame;
    const offset = inline && frame ? dimensions().rows - frame.lines.length : 0;
    const hit = frame?.attention?.find(hit => hit.row + offset === row - 1);
    // During a review the control always means "next": a frame drawn before
    // the landed message's acknowledgement may still name it.
    if (hit) { if (unreadReview === null) visitUnread(hit.event_seq); else if (!viewAttention().messages.length) closeUnreadReview(); else visitUnread(); return; }
    // While reviewing, only the control advances; context rows stay unread.
    if (unreadReview !== null) return;
    if (chatRosterAt(frame, column, row - offset)) { runCommand("who"); return; }
    const message = inline && !frame?.inline_top
      ? row - 1 < offset ? inlineHumanRows.get(inlineOutputRows - offset + row - 1) : undefined
      : frame?.human_messages?.find(hit => hit.row === row - 1)?.event_seq;
    if (message !== undefined) acknowledge(String(message));
  };
  const runCommand = (name: string, args = "") => {
    switch (name) {
      case "quit":
      case "exit":
      case "q":
        stop();
        return;
      case "clear": {
        if (args.trim()) { print("Use /clear to clear this room view; harness controls are separate."); return; }
        // Persist first: a failed write must leave the current view intact.
        clearedThrough = runtime.commands.clearHumanChat(identity, { room_id: roomId }).event_seq;
        transcript.clear();
        membershipNames.clear();
        readTracker.resetVisible();
        inlinePinHistory.reset();
        nativeScrollLedger.reset();
        inlineHistoryInitialized = false;
        inlineNeedsRebuild = false;
        nativeAway = false;
        inlineFrame = null;
        previousFrame = null;
        inlineOutputRows = inlineVisibleFloor = inlinePanelRows = 0;
        inlineHumanRows.clear();
        inlineReceiptRows.clear();
        visibleAttention.clear();
        awaitingReceipt.clear();
        trackedEvents.clear();
        deliveryStates.clear();
        historyCursor = clearedThrough + 1;
        historyExhausted = false;
        historyBefore = undefined;
        previousConversationEvent = undefined;
        printedSection = undefined;
        lastPrinted = "info";
        attention = runtime.commands.getHumanAttention({ room_id: roomId, human_id: selfId });
        humanAcknowledged = new Set(attention.acknowledged ?? []);
        hint = "Chat cleared · /older for saved messages";
        if (terminal) output.write("\u001b[3J\u001b[H\u001b[2J");
        if (inline) onResize(); else redraw();
        return;
      }
      case "bottom":
        if (unreadReview !== null) { closeUnreadReview(); return; }
        if (inline) {
          print("Use your terminal's scroll-to-bottom shortcut to return to live messages.");
          return;
        }
        transcript.scrollToBottom();
        redraw();
        return;
      case "older": {
        if (!inline) { scrollHistory(-100); return; }
        if (historyExhausted) { print("No older saved messages."); return; }
        const entries: RoomEvent[] = [];
        for (let page = 0; page < 10 && !historyExhausted; page++) {
          const earlier = runtime.commands.getRecentRoomEvents({
            room_id: roomId, limit: 100, before_event_seq: historyCursor,
            event_types: showTurnEvents ? undefined : CONVERSATION_EVENTS
          });
          // The service applies all filters before LIMIT; a short page is EOF.
          historyExhausted = earlier.length < 100;
          if (earlier.length) historyCursor = earlier[0].event_seq;
          entries.push(...earlier.filter(event => render(event) !== null));
          if (entries.length) break;
        }
        if (!entries.length) {
          print(historyExhausted ? "No older saved messages." : "No visible messages in this page; use /older to continue.");
          return;
        }
        hydrateReceipts(entries);
        const lines = entries.map(event => render(event)!).join("\n\n");
        print(`── Earlier saved messages ──\n${lines}\n── End of earlier page · /older for more ──`);
        return;
      }
      case "blockers": {
        openBlockers(args);
        return;
      }
      case "set": {
        openSet(args);
        return;
      }
      case "dep": {
        const [action = "list", dependency_id, ...words] = args.trim().split(/\s+/).filter(Boolean);
        if (!["show","list","note","accept","decline","cancel","verify","clear"].includes(action) ||
            (words.length && !["note","decline","cancel"].includes(action))) {
          print("Use /dep, /dep show D1 or tt dep request for a new dependency.");
          return;
        }
        const result = runtime.commands.dependency(identity, { room_id: roomId, action,
          operator: isOperator, dependency_id, body: words.join(" ") });
        print(formatDependency(result));
        void runtime.commands.flushWakes().catch(() => print("Pending notices remain queued."));
        return;
      }
      case "goals": {
        openGoals(args);
        return;
      }
      case "resolve": {
        const resolution = /^(B[1-9]\d*)\s+([\s\S]+)$/i.exec(args);
        if (!resolution) { print("Use /resolve ID <answer>."); return; }
        const [, resolves, body] = resolution;
        void Promise.resolve().then(() => runtime.commands.sendMessageAndWake(identity, { room_id: roomId, body, resolves }))
          .then(result => {
            if (closed) return;
            if (result.deduplicated) print(`${result.resolves} was already resolved in #${result.event_seq}.`);
            refreshStrip();
            redraw();
          }).catch(error => {
            if (!closed) print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          });
        return;
      }
      case "handoff": {
        const action = args.trim();
        if (action === "clear") {
          const cleared = runtime.commands.clearRoomHandoff(identity, roomId);
          print(cleared ? "Cleared the active room handoff." : NO_ACTIVE_ROOM_HANDOFF);
          return;
        }
        if (action) {
          print("Usage: /handoff [clear]");
          return;
        }
        const read = runtime.commands.readRoomHandoff(identity, roomId);
        if (!read) {
          print(NO_ACTIVE_ROOM_HANDOFF);
          return;
        }
        const { logbook, summary } = read;
        const stories = logbook.stories.flatMap(story => [`${nameOf(story.agent_id)} · handoff story`, story.body.trim()]);
        print([formatRoomHandoffHeader(summary), `Source room: ${logbook.source_path}`, logbook.context.trim(),
          ...(stories.length ? stories : ["No stories have been submitted."])].filter(Boolean).map(sanitizeChatText).join("\n"));
        return;
      }
      case "gc": {
        const action = args.trim();
        if (action && action !== "apply" && action !== "vacuum") {
          print("Usage: /gc [apply|vacuum]");
          return;
        }
        if (action && options.profile_gc_apply === false) {
          print("Open chat from an operator shell to apply profile GC. Use /gc to preview.");
          return;
        }
        try {
          const report = collectProfileGarbage({ dryRun: !action, vacuum: action === "vacuum" });
          print(formatProfileGc(report, true));
        } catch (error) {
          print(`! ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }
      case "keeper": {
        if (args.trim() === "actions") {
          const snapshot = readPortalSnapshot();
          const room = snapshot.rooms.find(room => room.id === roomId);
          const keeper = snapshot.keepers.find(entry => entry.alias === room?.keeper);
          const moveSnap = runtime.commands.getRoomKeeperMoveState(roomId);
          openChatManagement(
            "Keeper actions",
            keeper?.menu.filter(item => item.args.room_id === roomId) ?? [],
            { roomId, alias: moveSnap.keeper_alias, inbox: moveSnap.keeper_inbox }
          );
          return;
        }
        const [verb, alias, ...rest] = args.trim().split(/\s+/).filter(Boolean);
        if (!verb) {
          refreshMembers();
          print([describeKeeper(), "Chat privately with /keeper message <alias> <text> or read /keeper messages <alias>.", "External mail counts · /keeper canopy <alias>"].join("\n"));
        } else if (verb === "notice") {
          if (!alias || !/^[1-9]\d*$/.test(alias) ||
              (rest.length && (rest.length !== 2 || rest[0] !== "--mark-reviewed" || !/^[a-f0-9]{64}$/.test(rest[1]!)))) {
            print("Usage: /keeper notice <event-seq> [--mark-reviewed <fingerprint>]");
          } else if (!options.noticeCaller) {
            print("Only the registered keeper session can inspect this notice. Run tt keeper notice " + alias + " there.");
          } else {
            print(formatKeeperNotice(runtime.commands.keeperNotice(options.noticeCaller(), Number(alias), rest[1])));
          }
        } else if (verb === "inbox" && !alias) {
          // Human chat can inspect routing and ACK state, never another session's private return channel.
          print([describeKeeper(), ...keeperListLines(runtime.commands.listKeepers()),
            "Only the registered keeper can read its notices and visitor replies. In that session run tt keeper inbox --json or add --timeout 30 to wait. A queued delivery still needs acknowledgement. Inspect a failed legacy closure with /keeper notice <event-seq>."].join("\n"));
        } else if (verb === "list" && !alias) {
          const serverRun = listServerKeepers(resolveDataDir());
          const registered = runtime.commands.listKeepers();
          const starting = serverRun.filter(keeper => !registered.some(entry => entry.alias === keeper.alias));
          print([...keeperListLines(registered),
            ...serverRun.filter(keeper => !starting.includes(keeper)).map(keeper => `  ${sanitizeChatText(keeper.alias)} · ${sanitizeChatText(serverKeeperLine(keeper))}`),
            ...starting.map(keeper => `  ${sanitizeChatText(keeper.alias)} · not registered yet · ${sanitizeChatText(serverKeeperLine(keeper))}`)].join("\n"));
        } else if ((verb === "start" || verb === "stop" || verb === "restart") && alias) {
          const index = rest.indexOf("--harness");
          const harness = index === -1 ? "claude" : rest[index + 1];
          if (index !== -1 && (verb !== "start" || (harness !== "codex" && harness !== "claude"))) {
            print("Use /keeper start <alias> --harness claude or --harness codex (macOS only).");
            return;
          }
          if (index !== -1) rest.splice(index, 2);
          const modelIndex = rest.indexOf("--model");
          let model: string | undefined;
          if (modelIndex !== -1) {
            if (verb !== "start" || modelIndex + 1 >= rest.length || rest.indexOf("--model", modelIndex + 1) !== -1) {
              print("Usage: /keeper start <alias> [--harness claude|codex] [--model <id>] [--restricted|--full] [--no-remote] · /keeper stop <alias> · /keeper restart <alias>");
              return;
            }
            model = rest[modelIndex + 1];
            rest.splice(modelIndex, 2);
          }
          const flags = rest.filter(word => word.startsWith("--"));
          const allowed = verb === "start" ? ["--restricted", "--full", "--no-remote"] : [];
          if (rest.length !== flags.length || flags.some(flag => !allowed.includes(flag)) ||
              (flags.includes("--restricted") && flags.includes("--full"))) {
            print("Usage: /keeper start <alias> [--harness claude|codex] [--model <id>] [--restricted|--full] [--no-remote] · /keeper stop <alias> · /keeper restart <alias>");
            return;
          }
          try {
            if (verb === "start") {
              const name = alias.trim().toLowerCase();
              const registered = runtime.commands.listKeepers().find(keeper => keeper.alias === name);
              const result = startServerKeeper(resolveDataDir(), {
                alias, actor: selfId, harness: harness === "codex" ? "codex" : "claude", full: flags.includes("--full"), remote: harness === "claude" && !flags.includes("--no-remote"),
                ...(model !== undefined ? { model } : {}),
                registration: registered ? { reachable: registered.reachable } : null,
                roomCovers: folder => runtime.commands.peekRoomForPath({ context_path: folder }).room !== null
              });
              if (result.status === "sign_in_needed") return print(sanitizeChatText(serverKeeperLine(result.keeper)));
              print([...serverKeeperStartLines(result.status, result.keeper).map(sanitizeChatText),
                `Then /keeper set ${sanitizeChatText(result.keeper.alias)} gives it this room.`].join("\n"));
            } else if (verb === "stop") {
              const keeper = stopServerKeeper(resolveDataDir(), { alias, actor: selfId });
              print(`Keeper ${sanitizeChatText(keeper.alias)} is stopping. The server unregisters its inbox once its session has ended.` +
                (keeper.remote === "off" ? "" : `\nIts "keeper ${sanitizeChatText(keeper.alias)}" entry stays in Claude's session list until you archive it there.`));
            } else {
              const keeper = restartServerKeeper(resolveDataDir(), { alias, actor: selfId });
              print(`Keeper ${sanitizeChatText(keeper.alias)} restarts in the same session; /keeper list shows it when it is back.`);
            }
          } catch (error) {
            print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          }
        } else if (verb === "remote") {
          const mode = rest[0]?.trim().toLowerCase();
          if (!alias || rest.length !== 1 || (mode !== "on" && mode !== "off")) {
            print("Usage: /keeper remote <alias> on|off");
            return;
          }
          try {
            const dataDir = resolveDataDir();
            const normalized = alias.trim().toLowerCase();
            const target = listServerKeepers(dataDir).find(entry => entry.alias === normalized);
            if (!target) {
              print(`! The server runs no keeper named ${sanitizeChatText(normalized)}. Run /keeper list to inspect keepers.`);
              return;
            }
            if (target.generation === null || !target.session_id) {
              print(`! Keeper ${sanitizeChatText(target.alias)} is not running right now. Run /keeper list and try again.`);
              return;
            }
            const expectedInbox = runtime.commands.listKeepers({ conversationTokens: true })
              .find(entry => entry.alias === target.alias)?.conversation_inbox;
            const keeper = setServerKeeperRemoteControl(dataDir, {
              alias: target.alias,
              worker_id: target.worker_id,
              generation: target.generation,
              session_id: target.session_id,
              expected_version: target.desired_version,
              enabled: mode === "on",
              actor: selfId,
              verifyRegistration: (current) => {
                const actual = runtime.commands.listKeepers({ conversationTokens: true })
                  .find(entry => entry.alias === current.alias)?.conversation_inbox;
                if (actual !== expectedInbox) {
                  throw new Error("This keeper's registration changed. Run /keeper list and try again.");
                }
              }
            });
            print(`Requested remote control ${mode} for ${sanitizeChatText(keeper.alias)} (status: ${sanitizeChatText(keeper.remote)}). Run /keeper list to confirm live status.`);
          } catch (error) {
            print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          }
        } else if (verb === "rename") {
          if (!alias || rest.length !== 1) {
            print("Usage: /keeper rename <alias> <new-alias>");
            return;
          }
          try {
            const renamed = renameKeeper(resolveDataDir(), runtime.commands, identity, { alias, newAlias: rest[0]! });
            print(keeperRenameLines(renamed).map(sanitizeChatText).join("\n"));
            refreshMembers();
            void tellRenamedKeeper(runtime.commands, identity, renamed).then(notice => print(keeperRenameNoticeLine(notice)));
          } catch (error) {
            print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          }
        } else if (verb === "place") {
          const world = runtime.commands.readMapWorld();
          if (!world) {
            print("! Map world state is not initialized.");
            return;
          }
          const keeperPatches = world.patches.filter(patch => patch.kind === "keeper");
          const unassignedPatch = world.patches.find(patch => patch.kind === "unassigned");
          if (!alias) {
            const lines = [
              ...keeperPatches.map(patch => `  ${sanitizeChatText(patch.alias ?? "keeper")} · (${patch.x}, ${patch.y}) · v${patch.version}`),
              ...(unassignedPatch ? [`  No keeper · (${unassignedPatch.x}, ${unassignedPatch.y}) · fixed`] : []),
              "Usage: /keeper place <alias> <x> <y>"
            ];
            print(lines.join("\n"));
            return;
          }
          const lowerAlias = alias.trim().toLowerCase();
          const patch = keeperPatches.find(entry => (entry.alias ?? "").toLowerCase() === lowerAlias);
          if (!patch) {
            if (lowerAlias === "unassigned" || lowerAlias === "none" || lowerAlias === "no-keeper") {
              print("! Only keeper patches can be placed; No keeper stays fixed.");
            } else {
              print("! No registered keeper matches that alias.");
            }
            return;
          }
          if (rest.length === 0) {
            print(`Keeper ${sanitizeChatText(patch.alias ?? alias)} patch · (${patch.x}, ${patch.y}) · v${patch.version}\nUsage: /keeper place <alias> <x> <y>`);
            return;
          }
          if (rest.length !== 2) {
            print("Usage: /keeper place <alias> <x> <y>");
            return;
          }
          if (!selfId.startsWith("human:")) {
            print("! Only the operator can place a keeper patch.");
            return;
          }
          const x = Number(rest[0]);
          const y = Number(rest[1]);
          if (!Number.isFinite(x) || !Number.isFinite(y)) {
            print("! Choose finite coordinates within map bounds.");
            return;
          }
          try {
            const placed = runtime.commands.placeKeeperMapPatch(identity, {
              world_id: world.world_id,
              layout_version: world.layout_version,
              topology_revision: world.topology_revision,
              conversation_inbox: patch.key,
              expected_version: patch.version,
              x,
              y
            });
            print(`Placed keeper ${sanitizeChatText(placed.alias)} patch at (${placed.x}, ${placed.y}) (v${placed.version}).`);
          } catch (error) {
            print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          }
        } else if (verb === "canopy" && alias && !rest.length) {
          if (!isOperator) {
            print("Only an operator terminal can inspect Canopy delivery counts.");
            return;
          }
          const counts = runtime.commands.canopy(alias).status();
          print(`Canopy · ${sanitizeChatText(alias)} · ${counts.map(r => `${r.state} ${r.count}`).join(" · ") || "no outstanding mail"}`);
        } else if (verb === "message" && alias && rest.length) {
          const body = args.trim().replace(/^message\s+\S+\s+/, "");
          void runtime.commands.messageKeeper(identity, { alias, body })
            .then(result => print(`Keeper ${sanitizeChatText(alias)} · ${result.delivery_status}. Read with /keeper messages ${sanitizeChatText(alias)}.`))
            .catch(error => print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`));
        } else if (verb === "messages" && alias && !rest.length) {
          const messages = runtime.commands.listKeeperConversation(identity, alias);
          const title = `Private keeper conversation · ${sanitizeChatText(alias)}`;
          print(messages.length ? [title, ...messages.map(message =>
            `  ${message.direction === "reply" ? sanitizeChatText(alias) : "you"}: ${sanitizeChatText(message.body)}`)].join("\n") : `${title} · no messages`);
        } else if (verb === "set" && !alias) {
          openKeeperPicker();
        } else if (!rest.length && ((verb === "set" && alias) || (verb === "clear" && !alias))) {
          if (editor) {
            if (!selfId.startsWith("human:")) {
              print("! Only the operator designates a room's keeper.");
              return;
            }
            if (roomTree || memberMenu || rolesPanel || blockersPanel || setPanel || chatManagement || keeperPicker) {
              print("Close the current menu first.");
              return;
            }
            const moveBefore = runtime.commands.getRoomKeeperMoveState(roomId);
            if (verb === "clear") {
              if (!moveBefore.keeper_alias) {
                print("This room already has no keeper.");
                return;
              }
              openKeeperMoveConfirm({
                targetRoomId: roomId,
                targetAlias: null,
                targetInbox: null,
                targetReachable: true,
                expectedAlias: moveBefore.keeper_alias,
                moveState: moveBefore
              });
              return;
            }
            const keepers = runtime.commands.listKeepers({ conversationTokens: true });
            const match = keepers.find(entry => entry.alias.toLowerCase() === alias!.toLowerCase());
            if (!match) {
              print("! No registered keeper matches that alias.");
              return;
            }
            if (match.alias === moveBefore.keeper_alias && (!match.conversation_inbox || match.conversation_inbox === moveBefore.keeper_inbox)) {
              print(`Already kept by ${match.alias}.`);
              return;
            }
            openKeeperMoveConfirm({
              targetRoomId: roomId,
              targetAlias: match.alias,
              targetInbox: match.conversation_inbox ?? null,
              targetReachable: match.reachable,
              expectedAlias: null,
              moveState: moveBefore
            });
            return;
          }
          const moveBefore = runtime.commands.getRoomKeeperMoveState(roomId);
          const nextKeeper = runtime.commands.setRoomKeeper(identity, {
            room_id: roomId,
            alias: alias ?? null,
            expected: {
              move_fence: {
                v: 1,
                current_inbox: moveBefore.keeper_inbox,
                revision: moveBefore.revision,
                pending_digest: moveBefore.pending_digest
              }
            }
          });
          const moveAfter = runtime.commands.getRoomKeeperMoveState(roomId);
          const changed = moveBefore.keeper_inbox !== moveAfter.keeper_inbox || moveBefore.keeper_alias !== (nextKeeper?.alias ?? null);
          if (changed && moveBefore.pending_deliveries > 0) {
            print(`${moveBefore.pending_deliveries} pending keeper ${moveBefore.pending_deliveries === 1 ? "delivery" : "deliveries"} failed.`);
          }
          if (changed && moveBefore.dispatching_deliveries > 0) {
            print(`${moveBefore.dispatching_deliveries} in-flight ${moveBefore.dispatching_deliveries === 1 ? "delivery continues" : "deliveries continue"} on the previous keeper.`);
          }
          refreshMembers();
          redraw();
        } else {
          print("Usage: /keeper [list|inbox|canopy <alias>|notice|set [alias]|clear|start <alias> [--harness claude|codex]|stop <alias>|restart <alias>|remote <alias> on|off|rename <alias> <new-alias>|place [<alias> [<x> <y>]]|message <alias> <text>|messages <alias>]");
        }
        return;
      }
      case "who": {
        if (args.trim() === "actions" || args.trim().startsWith("actions ")) {
          openMemberManagement(args.trim().slice("actions".length).trim() || undefined);
          return;
        }
        refreshMembers();
        refreshHeadless(true);
        const states = members.filter(member => member.session_kind !== HUMAN_CHAT_SESSION_KIND &&
          member.process_liveness !== "gone").map(member => `${coloredName(member.agent_id)} ${sanitizeChatText(describeMemberState(member, {
            members, owner, owner_since: ownerSince, reserved_for: reservedFor, now: new Date(),
            columns: dimensions().columns, interrupt_statuses: interruptStatuses(), busy_members: busyMembers()
          }))}`);
        const unreachable = members.filter(isUnreachableMember).map(member => coloredName(member.agent_id));
        const remedies = unreachable.length ? [describeUnreachableRemedy(unreachable)] : [];
        print([describeRoom(), ...(states.length ? [states.join(" · "), ROSTER_LEGEND] : []), ...remedies, ...describeHeadless()].join("\n"));
        return;
      }
      case "roles": {
        const [action, target, ...rest] = args.trim().split(/\s+/).filter(Boolean);
        try {
          if (!action) {
            if (editor) { openRolesPanel(); return; }
            print(roomRoleBlock(runtime, roomId, null, true));
            return;
          }
          if (action === "default") {
            if (!target) { print("Usage: /roles default <harness> <roles|none|clear>"); return; }
            const roles = parseRoleList(rest.join(" "));
            void applyRoleDraft(runtime, identity, roomId, { defaults: { [target]: roles } }, roleOptions)
              .then(result => print(sanitizeChatText(result.summary)))
              .catch(error => print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`));
            return;
          }
          if (action === "set") {
            if (!target) { print("Usage: /roles set <agent|harness> <roles|none|clear>"); return; }
            void applyRoleChanges(runtime, identity, roomId, [{ subject: parseRoleSubject(target), roles: parseRoleList(rest.join(" ")) }])
              .then((result) => print(`Roles v${result.version} applied; told ${result.recipients.map((id) => sanitizeChatText(nameOf(id))).join(", ") || "nobody"}.`))
              .catch((error) => print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`));
            return;
          }
          print("Usage: /roles · /roles set <agent|harness> <roles|none|clear> · /roles default <harness> <roles|none|clear>");
        } catch (error) {
          print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
        }
        return;
      }
      case "up": {
        if (args.trim()) {
          const workerId = args.trim();
          void bringWorkerRoomUp(runtime.commands, resolveDataDir(), {
            worker_id: workerId, expected_room_id: roomId, actor: selfId, process_metadata: identity.process_metadata
          }).then(result => {
            if (closed) return;
            print(`Room reopened. Same-session restart queued for ${sanitizeChatText(result.worker_id)}.`);
            refreshHeadless(true);
            refreshMembers();
            redraw();
          }).catch(error => {
            if (!closed) print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          });
          return;
        }
        if (!roomDownStatusLine(runtime.commands.getRoomDown(roomId))) {
          print("Room is already open.");
          return;
        }
        runtime.commands.activateRoom(roomId, selfId, identity.process_metadata);
        refreshMembers();
        redraw();
        return;
      }
      case "model": {
        const tokens = args.trim() ? args.trim().split(/\s+/) : [];
        refreshHeadless(true);
        const here = headlessInRoom(joined);
        if (tokens.some(t => /^--(?:model|effort|harness|reset-model|reset-effort|refresh-catalog|except|retry|confirm|result)(?:=|$)/.test(t))) {
          const dataDir = resolveDataDir();
          const state = inspectServerState(dataDir);
          if (state.kind !== "ready") { print("! Worker state unavailable."); return; }
          const store = new ServerStore(serverDatabasePath(state.root.dir));
          try {
            const parsed = parseCommand(["server", "models", ...tokens]);
            const caps = readLiveServerCapabilities(serverPaths(state.root.dir).lock, systemProcessLiveness());
            const report = modelsCommand(parsed, store, () => modelEnvironment(dataDir, caps.includes("model_catalog_v1")), selfId, isOperator);
            for (const line of formatModels(report).split("\n")) print(sanitizeChatText(line));
            refreshHeadless(true);
          } catch (error) {
            print("! " + sanitizeChatText(error instanceof Error ? error.message : String(error)));
          } finally { store.close(); }
          redraw();
          return;
        }
        if (tokens.length === 0) {
          if (here.length === 0) {
            print("No managed headless workers in this room.");
            return;
          }
          for (const worker of here) {
            if (worker.model) {
              for (const line of formatWorkerModelLines(worker.worker_id, worker.model)) print(sanitizeChatText(line));
            } else {
              print(`${sanitizeChatText(worker.worker_id)} · model unknown`);
            }
          }
          return;
        }
        const workerId = tokens[0]!;
        const target = here.find((worker) => worker.worker_id === workerId);
        if (!target) {
          print(`No headless worker named ${sanitizeChatText(workerId)} in this room. Check /who or /model.`);
          return;
        }
        if (tokens.length === 1) {
          if (target.model) {
            for (const line of formatWorkerModelLines(target.worker_id, target.model)) print(sanitizeChatText(line));
          } else {
            print(`${sanitizeChatText(target.worker_id)} · model unknown`);
          }
          return;
        }
        const modelArg = tokens[1]!;
        const rest = tokens.slice(2);
        const confirmed = rest.includes("--yes");
        const modeToken = rest.find((t) => t !== "--yes");
        let mode: WorkerModelActionMode;
        if (modelArg === "--cancel" || modelArg === "cancel") {
          mode = "cancel_queued";
        } else if (!modeToken || modeToken === "next-turn" || modeToken === "next_turn") {
          mode = "next_turn";
        } else if (modeToken === "restart" || modeToken === "restart_same_session") {
          mode = "restart_same_session";
        } else if (modeToken === "fresh" || modeToken === "restart_fresh") {
          mode = "restart_fresh";
        } else {
          print("Usage: /model <worker> <model|--default|--cancel> [next-turn|restart|fresh] [--yes]");
          return;
        }
        if ((mode === "restart_same_session" || mode === "restart_fresh") && !confirmed) {
          print(mode === "restart_fresh"
            ? `Restarting ${sanitizeChatText(workerId)} into a brand-new conversation clears prior context. Re-run with --yes to confirm.`
            : `Restarting ${sanitizeChatText(workerId)} gracefully keeps this conversation and queued work. Re-run with --yes to confirm.`);
          return;
        }
        const state = inspectServerState(resolveDataDir());
        if (state.kind !== "ready") {
          print("! Worker state is unavailable.");
          return;
        }
        const lockPath = `${state.root.dir}/owner.lock`;
        const owner = readServerOwnerLock(lockPath);
        const requiredCap = requiredModelCapability(target.harness);
        if (typeof owner === "object" && systemProcessLiveness()(owner.pid, owner.process_started_at) === "alive" &&
            !(owner.capabilities ?? []).includes(requiredCap)) {
          print(`! ${modelUpgradeMessage(target.harness)}`);
          return;
        }
        const fence = target.model?.fence;
        if (!fence) {
          print("! Worker model state is not ready yet. Try again.");
          return;
        }
        const store = new ServerStore(serverDatabasePath(state.root.dir));
        try {
          const result = requestWorkerModelChange(store, {
            worker_id: workerId,
            model: modelArg === "--default" || modelArg === "default" || mode === "cancel_queued" ? null : modelArg,
            mode,
            fence,
            request_id: `chat-${randomUUID()}`,
            actor: selfId,
            at: new Date().toISOString(),
            roomCheck: () => {
              const currentRoom = runtime.commands.getRoomState({ room_id: joined.room_id, read_only: true }).room;
              if (currentRoom.archived_at) throw new Error(ARCHIVED_ROOM_WORKER_REASON);
              if (currentRoom.lifecycle === "down") throw new Error("The room is down. Reopen it first.");
            }
          });
          print(sanitizeChatText(formatWorkerModelChangeResult(result)));
          refreshHeadless(true);
          redraw();
        } catch (error) {
          print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          redraw();
        } finally {
          store.close();
        }
        return;
      }
      case "worker": {
        const steer = /^steer\s+(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim());
        if (steer) {
          const workerId = steer[1]!;
          const body = steer[2]?.trim() ?? "";
          const interrupt = /^--interrupt(?:\s|$)/.test(body);
          const text = interrupt ? body.replace(/^--interrupt(?:\s+|$)/, "") : body;
          if (!text || /^--or-restart(?:\s|$)/.test(text)) {
            print("Usage: /worker steer <worker> [--interrupt] <text>");
            return;
          }
          refreshHeadless(true);
          if (!headlessInRoom(joined).some(worker => worker.worker_id === workerId)) {
            print(`No headless worker named ${sanitizeChatText(workerId)} in this room. Check /who or /rooms.`);
            return;
          }
          void requestWorkerSteer({ dataDir: resolveDataDir(), workerId, actor: selfId, text, interrupt,
            processMetadata: identity.process_metadata }).then(result => {
            if (closed) return;
            print(sanitizeChatText(formatSteerOutcome(result)));
            refreshHeadless(true);
            redraw();
          }).catch(error => {
            if (closed) return;
            print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
            redraw();
          });
          return;
        }
        const tokens = args.trim() ? args.trim().split(/\s+/) : [];
        if (tokens[0] === "stall-interrupt") {
          const workerId = tokens[1];
          const mode = tokens[2]?.toLowerCase();
          if (tokens.length !== 3 || !workerId || (mode !== "on" && mode !== "off")) {
            print("Usage: /worker stall-interrupt <worker> on|off");
            return;
          }
          refreshHeadless(true);
          if (!headlessInRoom(joined).some((worker) => worker.worker_id === workerId)) {
            print(`No headless worker named ${sanitizeChatText(workerId)} in this room. Check /who or /rooms.`);
            return;
          }
          try {
            const enabled = mode === "on";
            const result = setWorkerStallInterrupt({
              dataDir: resolveDataDir(),
              workerId,
              enabled,
              actor: selfId,
              isOperator: isOperator && isManagementOperator()
            });
            print(enabled
              ? `${sanitizeChatText(result.worker)}: opt-in bounded stall auto-interrupt enabled (cancels stalled model turn once; never auto-restarts).`
              : `${sanitizeChatText(result.worker)}: stall auto-interrupt disabled (model silence notifies only).`);
            refreshHeadless(true);
            redraw();
          } catch (error) {
            print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
            redraw();
          }
          return;
        }
        if (tokens[0] !== "interrupt" || tokens.length < 2) {
          print("Usage: /worker interrupt <worker> [--or-restart] [reason], /worker steer <worker> [--interrupt] <text>, or /worker stall-interrupt <worker> on|off");
          return;
        }
        const workerId = tokens[1]!;
        let orRestart = false;
        const reasonParts: string[] = [];
        for (const token of tokens.slice(2)) {
          if (token === "--or-restart") {
            orRestart = true;
          } else {
            reasonParts.push(token);
          }
        }
        const reason = reasonParts.join(" ").trim() || null;
        refreshHeadless(true);
        const here = headlessInRoom(joined);
        if (!here.some((worker) => worker.worker_id === workerId)) {
          print(`No headless worker named ${sanitizeChatText(workerId)} in this room. Check /who or /rooms.`);
          return;
        }
        print(`Interrupting ${sanitizeChatText(workerId)}…`);
        void requestWorkerInterrupt({
          dataDir: resolveDataDir(),
          workerId,
          actor: selfId,
          processMetadata: identity.process_metadata,
          reason,
          orRestart
        }).then((result) => {
          if (closed) return;
          print(sanitizeChatText(formatInterruptOutcome(result)));
          refreshHeadless(true);
          redraw();
        }).catch((error) => {
          if (closed) return;
          print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
          redraw();
        });
        return;
      }
      case "snapshot": {
        if (args.trim()) { print("Usage: /snapshot"); return; }
        try {
          const snapshot = readPortalSnapshot();
          const attention = snapshot.needs.filter(need => !need.informational);
          const rooms = new Map(snapshot.rooms.map(room => [room.id, room]));
          print([
            `${snapshot.rooms.length} rooms · ${snapshot.keepers.length} keepers · ${snapshot.workers.length} headless workers`,
            ...attention.slice(0, 12).map(need => {
              const room = need.room_id ? rooms.get(need.room_id) : undefined;
              return `  ${room ? "#" + sanitizeChatText(room.name) + " · " : ""}${sanitizeChatText(need.summary)}`;
            }),
            ...(attention.length > 12 ? [`  ${attention.length - 12} more need attention`] : []),
            ...(snapshot.workers_problem ? [sanitizeChatText(snapshot.workers_problem)] : []),
            "Browse with /rooms. Export with tt snapshot --json, or run rooms portal in your shell."
          ].join("\n"));
        } catch (error) {
          print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
        }
        return;
      }
      case "archive":
      case "restore":
      case "delete": {
        const wanted = args.trim();
        if (!wanted && name === "restore") {
          const archived = readPortalSnapshot().archived_rooms;
          openChatManagement(`Archived (${archived.length})`, archived.flatMap(room => room.management_menu
            .filter(item => item.action === "room.restore").map(item => ({ ...item, label: item.label + " " + room.name }))));
          return;
        }
        const target = wanted
          ? resolveRoomSelector(runtime.commands.listRooms({ read_only: true, include_archived: true }).rooms, wanted)
          : runtime.commands.getRoomState({ room_id: roomId, read_only: true }).room;
        const room = findManagedRoom(target.room_id);
        // An open room is closed in one step, members and all; an archived one is only restored or deleted.
        const matches = (item: ChatManagementItem) => item.action === "room." + name ||
          (item.action === "room.close" && item.args.then === name);
        const item = room?.management_menu.find(matches);
        if (!item) { print("Action unavailable for this room."); return; }
        if (!item.enabled) { print(`! ${sanitizeChatText(item.reason || "Action unavailable")}`); return; }
        if (name === "delete" || item.action === "room.close") {
          if (!editor) { print(`Use the chat menu in a terminal to confirm ${item.label}.`); return; }
          openRoomManagement(target.room_id, matches);
        } else void runChatManagement(item, false);
        return;
      }
      case "rooms": {
        const trimmedRoomsArgs = args.trim();
        if (trimmedRoomsArgs === "up" && runtime.commands.getRoomDown(roomId)?.phase === "down") {
          print("Type /up to reopen this room.");
          return;
        }
        if (trimmedRoomsArgs === "start" || /^start\s+/.test(trimmedRoomsArgs)) {
          if (!isManagementOperator()) {
            print("! Starting a room requires a local operator session.");
            return;
          }
          const startTail = trimmedRoomsArgs.slice("start".length).trim();
          let startInput;
          try {
            startInput = parseChatRoomStartArgs(startTail);
          } catch (error) {
            print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
            return;
          }
          void (async () => {
            try {
              const started = await startPortalRoom(runtime.commands, resolveDataDir(), identity, startInput, { confirmFullAccess: showHeadlessAccessNotice });
              print(sanitizeChatText(formatPortalRoomStart(started)));
              if (consoleState) {
                try {
                  const target = runtime.commands.getRoomState({ room_id: started.room_id, read_only: true }).room;
                  switchTo(target, true);
                } catch {
                  // Room summary is already printed.
                }
              }
            } catch (error) {
              print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
            }
          })();
          return;
        }
        if (trimmedRoomsArgs) {
          try {
            const room = resolveRoomSelector(runtime.commands.listRooms({}).rooms.filter(room => room.state !== "closed"), trimmedRoomsArgs, consoleState?.anchor ?? options.context_path);
            switchTo(room, true);
          } catch (error) { print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`); }
          return;
        }
        if (editor) { openRoomTree(); return; }
        if (!consoleState) { print("This console shows one room."); return; }
        refreshHeadless(true);
        const sets = treeSets();
        const setLines = sets.length > 0
          ? ["Saved sets:", ...sets.flatMap(set => [
              `  set ${sanitizeChatText(set.name)} (${set.paths.length} ${set.paths.length === 1 ? "room" : "rooms"})`,
              ...set.paths.map(memberPath => `    · ${sanitizeChatText(memberPath)}`)
            ]), ""]
          : [];
        print([...setLines, "Active rooms on this host:", ...treeRooms().filter(room => room.active).map(room => {
          const parts = [...(room.headless ? [`${room.headless} headless`] : []), ...headlessCountParts({ held: room.held ?? 0,
            stale: room.stale ?? 0, missing: room.missing ?? 0 }), ...(room.blocked ? [`${room.blocked} blocked`] : [])];
          const headlessNote = parts.map((part) => ` · ${part}`).join("");
          return room.open === false
            ? `  #${sanitizeChatText(room.name)}  ${sanitizeChatText(room.path)}  not open${headlessNote} · /go ${sanitizeChatText(room.open_path ?? room.path)}`
            : `${room.id === roomId ? "*" : " "} #${sanitizeChatText(room.name)}  ${sanitizeChatText(room.path)}  ${room.agents} agents · ${room.consoles} consoles${headlessNote}${room.recovery_workers?.map(worker => ` · Bring room up: /up ${sanitizeChatText(worker)}`).join("") ?? ""}${room.unread ? ` · ${room.unread} for you` : ""} · ${room.id}`;
        }), ...(() => {
          const archived = treeRooms().filter(room => room.archived);
          return archived.length ? ["", `Archived (${archived.length}):`,
            ...archived.map(room => `  #${sanitizeChatText(room.name)} · /restore ${room.id}`)] : [];
        })(), ...(headless.notice ? [sanitizeChatText(headless.notice)] : []),
          "Open with /rooms <room-id>. /go stays within this repository."].join("\n"));
        return;
      }
      case "attach": {
        const file = args.trim();
        if (!file) {
          print("Usage: /attach <image file>. Ctrl+V attaches the clipboard's image.");
          return;
        }
        try {
          const marker = images.fromPastedText(file) ?? images.fromFile(file);
          editor?.insertText(`${marker} `);
        } catch (error) {
          print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
        }
        return;
      }
      case "go": {
        if (!consoleState) { print("This console shows one room."); return; }
        if (!args.trim()) { print("Usage: /go <room>, e.g. /go api, /go root"); return; }
        try {
          // /go stays inside this console's repository.
          const local = runtime.commands.listRooms({}).rooms.filter((room) =>
            isWithinOrSame(room.canonical_path, consoleState.anchor) && !insideNestedRepository(room.canonical_path, consoleState.anchor));
          let room: PathRoom;
          try {
            room = resolveRoomSelector(local, args.trim(), consoleState.anchor);
          } catch (error) {
            // A directory (relative to this checkout) opens its room the way a
            // join from there would, e.g. a committed declaration nobody has
            // joined yet on this machine. Only for a plain path-shaped argument
            // with no match at all: `#name` and ambiguous names keep their error.
            const target = args.trim();
            const noMatch = error instanceof Error && error.message.startsWith("No open room matches");
            const opened = noMatch && !target.startsWith("#") ? openRoomAtPath(target) : null;
            if (!opened) throw error;
            room = opened;
          }
          switchTo(room);
        } catch (error) {
          print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
        }
        return;
      }
      case "invite": {
        const raw = args.trim();
        if (!raw) openMemberMenu(undefined, true);
        else invite(parseChatInviteArgs(raw));
        return;
      }
      case "members": {
        openMemberMenu();
        return;
      }
      case "kick": {
        refreshMembers();
        const resolved = resolveChatKick(args, members, selfId, lostMembers);
        if ("lost" in resolved) {
          const lostId = resolved.lost.agent_id;
          if (resolved.stop) { confirmMemberStop(lostId, resolved.reason); return; }
          runtime.commands.kickMember(identity, { room_id: roomId, target_agent_id: lostId, reason: resolved.reason });
          refreshMembers();
          const was = lostMemberLabel(resolved.lost) === "dormant" ? "dormant" : "lost";
          print(`Removed ${was} member ${sanitizeChatText(lostId)}; that session can no longer rejoin this room.`, "ok");
          return;
        }
        const { target, force, stop, reason } = resolved;
        if (stop) { confirmMemberStop(target.agent_id, reason); return; }
        let ownershipNote = "";
        try {
          const result = runtime.commands.kickMember(identity, { room_id: roomId, target_agent_id: target.agent_id, force, reason });
          if (result.target_was_owner) ownershipNote = " Its turn was revoked.";
          else if (result.target_was_reserved_for) ownershipNote = " Its next-turn reservation was cleared.";
        } catch (error) {
          if (error instanceof ProtocolError && error.code === "target_active") {
            const state = target.process_liveness === "alive" ? "is still running" :
              target.process_liveness === "gone" ? "has just ended; the liveness grace period has not elapsed" : "is not confirmed ended";
            print(`! ${sanitizeChatText(target.agent_id)} ${state}. Use /kick --force ${sanitizeChatText(target.agent_id)} to remove it from the room.`);
            return;
          }
          throw error;
        }
        refreshMembers();
        print(`Removed ${sanitizeChatText(target.agent_id)} from the room.${ownershipNote}`, "ok");
        return;
      }
      case "unread":
        visitUnread();
        return;
      case "ack":
        acknowledge(args);
        return;
      case "theme": {
        try {
          if (args.trim()) {
            const previous = chatThemeName();
            setChatTheme(args);
            try { runtime.commands.setHumanChatTheme(identity, { room_id: roomId, theme: chatThemeName() }); }
            catch (error) { setChatTheme(previous); throw error; }
            themeSource = "saved";
            if (consoleState) consoleState.theme_source = themeSource;
          }
          transcript.invalidate();
          previousFrame = null;
          print(`Theme: ${chatThemeName()} (${themeSource}). Choose /theme lantern, /theme tide or /theme dusk.`, "ok");
          // Inline output already written to the normal screen is outside the
          // composer diff. Rebuild its visible tail, as for terminal reflow.
          if (inline) onResize();
        } catch (error) {
          print(`! ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }
      case "events":
        showTurnEvents = !showTurnEvents;
        transcript.invalidate();
        print(`Stick events ${showTurnEvents ? "shown" : "hidden"}.`);
        return;
      case "help":
        print(formatChatHelp(dimensions().columns - 1, options.color, args.trim() === "keys", inline, terminalColorMode()));
        return;
      default:
        print(`! Unknown command /${name}. Try /help.`);
    }
  };

  // Messages are separated by a blank line; consecutive stick/membership
  // lines stay compact underneath the message they follow.
  let lastPrinted: "message" | "system" | "info" = "info";
  const printEvent = (event: RoomEvent, historical = false) => {
    if (event.event_seq <= clearedThrough) return;
    if (terminal && !historical && event.event_type === "message_sent" && !event.from_agent_id?.startsWith("human:")) {
      // A message from elsewhere to a member nothing can wake is marked
      // undelivered until that member's receipt arrives.
      const payload = event.payload as { recipients?: unknown } | null;
      const recipients = event.to_agent_id ? [event.to_agent_id]
        : Array.isArray(payload?.recipients) ? payload.recipients.filter((id): id is string => typeof id === "string") : [];
      // One between waits has it held: pending until its receipt.
      const marks = recipients.flatMap((agent): Array<[string, string]> => {
        const member = members.find(row => row.agent_id === agent);
        return !member ? [] : isUnreachableMember(member) ? [[agent, "unreachable"]]
          : isHeldMember(member) ? [[agent, "sent"]] : [];
      });
      if (marks.length > 0) trackedEvents.set(event.event_seq, event);
      for (const [agent, state] of marks) {
        if (!deliveryStates.get(event.event_seq)?.has(agent)) rememberDelivery(event.event_seq, agent, state);
        trackReceipt(event.event_seq, agent);
      }
    }
    if (!historical && event.event_type === "message_sent" && event.from_agent_id?.startsWith("human:")) {
      // Named recipients are known from the event itself; a room message's
      // recipients come from this console's own send result instead.
      // Every recipient gets a pending icon from the first paint, taken from
      // the send-time snapshot on the event itself, so later acks only swap it.
      const payload = event.payload as { recipients?: unknown; sent_to?: unknown } | null;
      const listed = Array.isArray(payload?.recipients) ? payload.recipients : payload?.sent_to;
      const recipients = event.to_agent_id ? [event.to_agent_id]
        : Array.isArray(listed) ? listed.filter((id): id is string => typeof id === "string") : [];
      if (recipients.length > 0) trackedEvents.set(event.event_seq, event);
      while (trackedEvents.size > 2_000) trackedEvents.delete(trackedEvents.keys().next().value!);
      for (const agent of recipients) {
        const states = deliveryStates.get(event.event_seq);
        const stranded = members.some(member => member.agent_id === agent && isUnreachableMember(member));
        if (!states?.has(agent)) rememberDelivery(event.event_seq, agent, stranded ? "unreachable" : "sent");
        if (deliveryStates.get(event.event_seq)?.get(agent) !== "delivered") trackReceipt(event.event_seq, agent);
      }
    }
    const membershipNamesChanged = observeMembershipNames([event]);
    if (render(event) !== null && isChatConversationActivity(event)) {
      if (startsChatConversation(previousConversationEvent, event) &&
          (!historyBefore || Date.parse(event.created_at) > Date.parse(historyBefore))) {
        historyBefore = event.created_at;
        transcript.invalidate();
      }
      previousConversationEvent = event;
    }
    if (event.event_type === "leave" && event.from_agent_id) {
      departedAgents.add(event.from_agent_id);
    } else if (event.event_type === "kick" && event.to_agent_id) {
      departedAgents.add(event.to_agent_id);
    } else if (event.event_type === "join" && event.from_agent_id) {
      departedAgents.delete(event.from_agent_id);
    }
    if (terminal) transcript.appendEvent(event);
    if (fullscreen) {
      if (
        event.event_type === "message_sent" &&
        event.to_agent_id === selfId &&
        event.from_agent_id !== selfId
      )
        output.write("\u0007");
      redraw();
      return;
    }
    if (inline && inlineTopMode()) {
      drawTopViewport();
      lastPrinted = event.event_type === "message_sent" ? "message" : "system";
      return;
    }
    const line = render(event);
    if (line === null) {
      return;
    }
    const section = chatSectionLabel(event, formatContext());
    if (section !== printedSection) {
      if (inline) writeInline(`── ${section} ──`);
      else print(`── ${section} ──`);
      printedSection = section;
    }
    const isMessage = event.event_type === "message_sent";
    if (isMessage || lastPrinted === "message") {
      if (inline) writeInline(""); else print("");
    }
    const forMe =
      isMessage &&
      event.to_agent_id === selfId &&
      event.from_agent_id !== selfId;
    const headerRow = inlineOutputRows;
    if (inline && isHumanAttentionMessage(event, selfId) && !humanAcknowledged.has(event.event_seq)) {
      const rows = line.split(/\r?\n/).flatMap(text => wrapStyledLine(text, Math.max(1, dimensions().columns - 1)));
      for (let offset = 0; offset < rows.length; offset++) inlineHumanRows.set(headerRow + offset, event.event_seq);
    }
    if (inline) writeInline(forMe ? `${line}\u0007` : line);
    else print(forMe && terminal ? `${line}\u0007` : line);
    if (inline && deliveryStates.has(event.event_seq)) inlineReceiptRows.set(event.event_seq, headerRow);
    lastPrinted = isMessage ? "message" : "system";
    // Revise the existing visible rows too, without clearing native scrollback.
    if (inline && membershipNamesChanged && !historical) onResize();
  };

  // The input controller inserts the marker and holds later keys until then.
  const pasteImage = async (): Promise<string | null> => {
    try {
      const marker = await images.fromClipboard();
      if (!marker && !closed) print("No image on the clipboard.");
      return marker;
    } catch (error) {
      if (!closed) print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
      return null;
    }
  };

  // A Cmd+V the terminal forwarded as a key: an image when there is one,
  // otherwise the clipboard text, as an ordinary paste would insert it.
  const pasteClipboard = async (): Promise<string | null> => {
    try {
      const marker = await images.fromClipboard();
      if (marker) return `${marker} `;
      const text = await readClipboardText();
      if (text) return images.fromPastedText(sanitizeChatText(text)) ?? sanitizeChatText(text);
      if (!closed) print("The clipboard is empty.");
      return null;
    } catch (error) {
      if (!closed) print(`! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`);
      return null;
    }
  };

  const handleLine = (line: string) => {
    const parsed = parseChatInput(line);
    switch (parsed.kind) {
      case "empty":
        return;
      case "error":
        print(`! ${parsed.message}`);
        return;
      case "command":
        transcript.scrollToBottom();
        runCommand(parsed.name, parsed.args);
        return;
      case "send":
        transcript.scrollToBottom();
        send(parsed.to, parsed.body, parsed.interrupt);
        return;
    }
  };

  const onCycleRoom = (direction: -1 | 1) => {
    if (!consoleState) return;
    refreshStrip();
    const ring = [joined.canonical_path, ...cycleOrder.map((room) => room.canonical_path)].sort();
    if (ring.length < 2) { print("No other open rooms in this repository."); return; }
    const next = ring[(ring.indexOf(joined.canonical_path) + direction + ring.length) % ring.length];
    const room = cycleOrder.find((candidate) => candidate.canonical_path === next);
    if (room) switchTo(room);
  };
  const onEmptyEscape = () => {
    void (async () => {
      try {
        refreshMembers();
        refreshHeadless(true);
        const plan = planChatInterrupts(members, selfId, headlessInRoom(joined));
        if (plan.kind === "none") {
          interruptHint = { text: "nothing to interrupt", until: Date.now() + 3_000 };
          lastInterruptSignature = interruptSignature();
          redraw();
          return;
        }
        interruptHint = null;
        await Promise.all(plan.steps.map(async (step) => {
          if (step.kind === "unsupported") return;
          if (step.kind === "headless") {
            interruptIndicators.set(step.agent_id, {
              kind: "timed", label: "cancel requested", until: Date.now() + 15_000
            });
            if (!closed) {
              lastInterruptSignature = interruptSignature();
              redraw();
            }
            try {
              const result = await requestWorkerInterrupt({
                dataDir: resolveDataDir(),
                workerId: step.worker_id,
                actor: selfId,
                processMetadata: identity.process_metadata
              });
              if (result.outcome !== "not_busy") {
                interruptIndicators.set(step.agent_id, {
                  kind: "timed",
                  label: result.outcome === "interrupted" ? "interrupted" : `interrupt ${result.outcome}`,
                  until: Date.now() + 3_000
                });
              } else {
                interruptIndicators.delete(step.agent_id);
              }
            } catch {
              interruptIndicators.set(step.agent_id, {
                kind: "timed", label: "interrupt failed", until: Date.now() + 3_000
              });
            }
            return;
          }
          if (step.kind === "codex") {
            const member = members.find((candidate) => candidate.agent_id === step.agent_id);
            let result = await interruptCodexThread(step.thread_id);
            let keySent = false;
            if (["unavailable", "failed"].includes(result) && member) {
              const paneResult = interruptCodexHerdr(member);
              if (paneResult !== "unavailable") { result = paneResult; keySent = paneResult === "sent"; }
            }
            if (result !== "idle") interruptIndicators.set(step.agent_id, {
              kind: "timed", label: keySent ? "cancel requested" : result === "sent" ? "interrupted" : `interrupt ${result}`,
              until: Date.now() + 3_000
            });
            return;
          }
          const result = requestHookInterrupt("claude", step.session_id);
          interruptIndicators.set(step.agent_id, result === "failed"
            ? { kind: "timed", label: "interrupt failed", until: Date.now() + 3_000 }
            : { kind: "claude", session_id: step.session_id });
        }));
        if (!closed) {
          lastInterruptSignature = interruptSignature();
          redraw();
        }
      } catch (error) {
        if (isRoomGone(error)) {
          reportRoomClosed();
          stop();
        } else if (!closed) {
          interruptHint = { text: "interrupt unavailable", until: Date.now() + 3_000 };
          lastInterruptSignature = interruptSignature();
          redraw();
        }
      }
    })();
  };
  const submit = (line: string) => {
    try {
      handleLine(line);
    } catch (error) {
      if (isRoomGone(error)) {
        reportRoomClosed();
        stop();
      } else
        print(
          `! ${sanitizeChatText(error instanceof Error ? error.message : String(error))}`
        );
    }
    redraw();
  };
  const onSignal = () => stop();
  const onInterrupt = () => { if (!externalEditorActive) editor?.clear(); };
  const resumeNativeScrollOnInput = () => {
    if (closed || externalEditorActive || !nativeAway) return;
    // Herdr returns to the live tail before forwarding operator input. Resume
    // even if its scroll event lags or the stream died, without pretending
    // that any pending message was read or acknowledged.
    nativeAway = false;
    resumeInlineTail();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  if (terminal) {
    process.on("SIGINT", onInterrupt);
    process.on("exit", restore);
    process.on("uncaughtExceptionMonitor", restore);
    output.on("resize", onResize);
  }
  try {
    if (terminal && options.herdr && readHerdrPluginState(options.herdr.runner) === "enabled") {
      try {
        chatLinks = await startChatLinkServer({ paneId: options.herdr.pane_id, onAck: seq => {
          if (closed || externalEditorActive) return false;
          if (unreadReview === null) return visitUnread(seq);
          if (!viewAttention().messages.length) { closeUnreadReview(); return true; }
          return visitUnread();
        } });
      } catch { /* Pins and /ack still work without a local link endpoint. */ }
    }
    const herdrSocket = options.herdr?.socket_path;
    if (inline && terminal && options.herdr && herdrSocket) {
      // Without the stream, pending messages simply pin when pushed off screen.
      nativeScroll = subscribePaneScroll({ socketPath: herdrSocket, paneId: options.herdr.pane_id, onScroll: scroll => {
        if (closed) return;
        const away = scroll.offset_from_bottom > 0;
        const awayChanged = away !== nativeAway;
        if (away && awayChanged) { readTracker.resetVisible(); freezeInlineHistory(); paintBrowsingFrame(); }
        nativeAway = away;
        if (awayChanged || scroll.offset_from_bottom > 0) readTracker.recordActivity();
        const seqs = unreadReview === null ? nativeScrollLedger.observe(scroll) : [];
        transcript.markHumanMessagesTraversed(seqs);
        acknowledgeTraversed();
        if (!away && awayChanged && inlineNeedsRebuild) {
          resumeInlineTail();
        } else if (attention.total > 0 && (awayChanged || attention.messages.some(event => seqs.includes(event.event_seq)))) drawComposer();
      } });
    }
    if (fullscreen) {
      screenActive = true;
      output.write(
        "\u001b[?1049h\u001b[?2004h\u001b[?1004h" + ENHANCED_KEYS_ON +
          (options.mouse === true ? "\u001b[?1000h\u001b[?1006h" : "")
      );
      editor = new ChatInputController({
        input: options.input,
        columns: dimensions().columns - 1,
        onOperatorInput: nativeScroll ? resumeNativeScrollOnInput : undefined,
        onActivity: onOperatorActivity,
        onFocusChange,
        onChange: () => {
          if (editor?.draft.line && editor.draft.line !== hintDraft) { hint = null; interruptHint = null; hintDraft = undefined; }
          redraw();
        },
        onSubmit: submit,
        canSubmit: canSubmitDraft,
        onClear: () => {
          hint = "type /quit to exit";
        },
        onEmptyEscape,
        onCycleRoom,
        onRoomTree: openRoomTree,
        onNextUnread: nextUnread,
        onImagePaste: pasteImage,
        onClipboardPaste: pasteClipboard,
        transformPaste: (text) => images.fromPastedText(text),
        onQuit: stop,
        onBottom: () => {
          transcript.scrollToBottom();
          redraw();
        },
        onScroll: (kind, amount) => {
          const { columns, rows } = dimensions();
          const draft = editor?.draft ?? { line: "", cursor: 0 };
          const height = chatTranscriptHeight({ draft, columns, rows, room_path: joined.canonical_path });
          if (height === 0) return;
          scrollHistory(amount * (kind === "pages" ? Math.max(1, height - 1) : 1));
        },
        onClick,
        onRightClick: (column, row) => {
          if (!options.mouse || rolesPanel || memberMenu) return;
          const target = chatMemberAt(previousFrame, column, row);
          if (target) openMemberMenu(target);
        },
        onWheel: (row, direction) => {
          const size = dimensions();
          const draft = editor?.draft ?? { line: "", cursor: 0 };
          const layout = { ...size, draft, room_path: joined.canonical_path };
          const region = chatWheelRegion(layout, row);
          if (region === "prompt") editor?.scrollPrompt(direction);
          else if (region === "transcript") {
            scrollHistory(direction * 3);
          }
          redraw();
        },
        completionCount: (draft) => completionsFor(draft).length,
        complete: (draft, index) => {
          const matches = completionsFor(draft);
          return matches[Math.min(index, matches.length - 1)]?.draft ?? null;
        }
      });
    } else if (inline) {
      // The terminal keeps its normal screen and owns scrollback, selection,
      // and the wheel. The same editor as full-screen mode handles bracketed
      // paste, multiline drafts, and completion; only the drawing differs.
      inlineActive = true;
      // Start at the bottom row so the composer sits at the foot of the pane
      // from the first frame and history grows upward above it. Padding only
      // to the bottom keeps whatever was already on screen in view.
      const row = await queryCursorRow(options.input, output);
      const rows = dimensions().rows;
      if (row !== null && row < rows) output.write("\n".repeat(rows - row));
      output.write("\u001b[?2004h\u001b[?1004h" + ENHANCED_KEYS_ON);
      editor = new ChatInputController({
        input: options.input,
        columns: dimensions().columns - 1,
        onOperatorInput: nativeScroll ? resumeNativeScrollOnInput : undefined,
        onActivity: onOperatorActivity,
        onFocusChange,
        onChange: () => {
          if (editor?.draft.line) interruptHint = null;
          drawComposer();
        },
        canSubmit: canSubmitDraft,
        onSubmit: (line) => {
          eraseComposer();
          submit(line);
          drawComposer();
        },
        onClear: () => {
          hint = "type /quit to exit";
        },
        onEmptyEscape,
        onCycleRoom,
        onRoomTree: openRoomTree,
        onNextUnread: nextUnread,
        onImagePaste: pasteImage,
        onClipboardPaste: pasteClipboard,
        transformPaste: (text) => images.fromPastedText(text),
        onClick,
        onQuit: stop,
        // Scrollback belongs to the terminal in append mode; when the inline
        // top viewport owns the screen, keyboard scrolling traverses it live.
        onBottom: () => {
          if (!inlineTopMode()) return;
          transcript.scrollToBottom();
          redraw();
        },
        onScroll: (kind, amount) => {
          if (!inlineTopMode()) return;
          const height = inlineTopTranscriptHeight(topViewportInput());
          if (!height) return;
          scrollHistory(amount * (kind === "pages" ? Math.max(1, height - 1) : 1));
        },
        completionCount: (draft) => completionsFor(draft).length,
        complete: (draft, index) => {
          const matches = completionsFor(draft);
          return matches[Math.min(index, matches.length - 1)]?.draft ?? null;
        }
      });
      drawComposer();
    } else {
      rl = readline.createInterface({ input: options.input, terminal: false });
      rl.on("line", submit);
      rl.on("close", () => {
        closed = true;
      });
    }
    refreshMembers(true);
    if (owner) {
      const [lastGrant] = runtime.commands.getRecentRoomEvents({
        room_id: roomId,
        limit: 1,
        event_types: OWNERSHIP_EVENTS
      });
      ownerSince =
        lastGrant?.to_agent_id === owner ? lastGrant.created_at : null;
    }
    print(`Talking Stick chat · ${sanitizeChatText(joined.canonical_path)}`);
    if (joined.room_handoff) print(sanitizeChatText(`${formatRoomHandoffHeader(joined.room_handoff)} · /handoff`));
    if (!fullscreen) {
      print(describeRoom());
    }
    print(
      "Type to message the room, @agent anywhere in the text to message matching agents, /help for commands."
    );
    if (options.launch_notice) print(options.launch_notice, "info");
    if (options.launch_status) {
      const status = options.launch_status;
      void (async () => {
        try {
          for await (const update of status) {
            if (closed) return;
            const kind: ChatNoticeKind = update.state === "failed" || update.state === "blocked" || update.state === "ambiguous"
              ? "error"
              : update.state === "confirmed" || update.state === "joined_unverified" || update.state === "started"
                ? "ok" : "info";
            print(`${update.agent}: ${update.state} — ${update.detail}`, kind);
          }
        } catch { /* The launch feed closed. */ }
      })();
    }

    const head = runtime.commands.getLatestEventSeq({ room_id: roomId });
    const historyEvents =
      options.history === 0
        ? []
        : runtime.commands
            .getRecentRoomEvents({
              room_id: roomId,
              limit: HISTORY_SCAN_EVENTS,
              after_event_seq: clearedThrough,
              before_event_seq: head + 1,
              event_types: showTurnEvents ? undefined : CONVERSATION_EVENTS
            })
            .filter(
              (event) => event.event_seq <= head && render(event) !== null
            )
            .slice(-Math.max(0, options.history));
    // A resume generated by opening this console isn't old history, even with --history 0.
    const resumeNotice = runtime.commands.getRecentRoomEvents({
      room_id: roomId, limit: 1, after_event_seq: beforeJoin, before_event_seq: head + 1,
      event_types: ["room_resumed", "room_reopened"]
    })[0];
    if (resumeNotice?.from_agent_id === selfId && resumeNotice.payload?.blocker_review_count &&
      !historyEvents.some(event => event.event_seq === resumeNotice.event_seq)) {
      historyEvents.push(resumeNotice);
    }
    historyCursor = historyEvents[0]?.event_seq ?? head + 1;
    // Determine the latest conversation before rendering so its predecessor
    // is dimmed even on the first frame (including non-terminal output).
    const conversationEvents = historyEvents.filter(isChatConversationActivity);
    for (let index = 1; index < conversationEvents.length; index += 1) {
      if (startsChatConversation(conversationEvents[index - 1], conversationEvents[index])) {
        historyBefore = conversationEvents[index].created_at;
      }
    }
    hydrateReceipts(historyEvents);
    observeMembershipNames(historyEvents);
    for (const event of historyEvents) {
      printEvent(event, true);
    }

    refreshAttention();
    refreshReleaseStatus();
    redraw();
    if (inline && attention.total) onResize();

    let cursor = head;
    viewedSeq = head;
    const savedDraft = consoleState?.drafts.get(roomId);
    if (savedDraft) editor?.setDraft(savedDraft);
    refreshHeadless(true);
    announceBlockers({ quiet: true });
    // A one-time profile notice, such as the shrooms rename, shown once per
    // profile across every console and terminal.
    if (options.profile_notices) {
      try {
        for (const text of runtime.commands.claimProfileNotices()) print(sanitizeChatText(text), "info");
      } catch { /* Chat still opens if the notice can't be read. */ }
    }
    if (refreshStrip() || headlessMarkerForms.length || blockerCount(roomId)) redraw();
    let busyAttempts = 0;
    let lastWakeRelay = Date.now();
    while (!closed) {
      try {
        let result;
        try {
          result = await runtime.commands.waitForEvents({
            agent_id: selfId,
            room_id: roomId,
            after_event_seq: cursor,
            target_agent_id: "any",
            max_wait_ms: options.poll_ms ?? DEFAULT_POLL_MS
          });
        } catch (error) {
          if (error instanceof ProtocolError && error.code === "room_not_found") {
            reportRoomClosed();
            break;
          }
          throw error;
        }

        const stateChanged = result.events.some((event) =>
          STATE_CHANGE_EVENTS.has(event.event_type)
        );
        const statusStale = Date.now() - lastStatusDraw >= STATUS_REFRESH_MS;
        if (statusStale) refreshReleaseStatus();
        const presenceStale = Date.now() - lastPresenceRefresh >= PRESENCE_REFRESH_MS;
        if (stateChanged || statusStale || presenceStale) {
          refreshMembers(stateChanged || presenceStale);
        }
        const headlessChanged = refreshHeadless();
        if (Date.now() - lastStripRefresh >= STRIP_REFRESH_MS || result.events.some(event => event.payload?.resolves ||
            event.event_type === "room_reopened" || event.event_type === "room_resumed" ||
            event.event_type === "goal_confirmed" || event.event_type === "goal_closed" ||
            event.event_type === "goal_added" || event.event_type === "goal_updated" ||
            event.event_type === "blocker_confirmed" || event.event_type === "blocker_withdrawn")) {
          announceBlockers();
          const changed = refreshStrip();
          refreshTree();
          refreshSetPanel();
          refreshGoals();
          if (changed || headlessChanged || roomTree || setPanel || goalsPanel) redraw();
        } else if (headlessChanged) redraw();
        hydrateReceipts(result.events);
        for (const event of result.events) {
          if (OWNERSHIP_EVENTS.includes(event.event_type)) {
            ownerSince = event.created_at;
          }
          printEvent(event);
          if (event.event_type === "close") {
            reportRoomClosed();
            closed = true;
          }
        }
        cursor = result.cursor_event_seq;
        viewedSeq = cursor;
        if (!closed && (result.events.length > 0 || Date.now() - lastWakeRelay >= WAKE_RELAY_MS)) {
          lastWakeRelay = Date.now();
          await runtime.commands.flushWakes(roomId).catch(() => { /* pending wakes stay durable */ });
        }
        if (!closed) {
          checkReceipts();
          const hasMessage = result.events.some(event => event.event_type === "message_sent");
          if (hasMessage || statusStale) refreshAttention(hasMessage);
          syncVisibleRead();
        }
        const interruptChanged = (interruptIndicators.size > 0 || interruptHint !== null) &&
          interruptSignature() !== lastInterruptSignature;
        if ((stateChanged || statusStale || interruptChanged) && !closed) {
          lastInterruptSignature = interruptSignature();
          redraw();
          lastStatusDraw = Date.now();
        }
        if (busyAttempts) {
          busyAttempts = 0;
          hint = null;
          redraw();
        }
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
        // Presence and maintenance writes may contend even during a read
        // cycle. Keep the editor alive and retry from the last rendered event.
        // Never retry a send here: its commit may already have succeeded.
        busyAttempts++;
        hint = "database busy · retrying";
        if (busyAttempts === 1) {
          if (terminal) redraw();
          else print("Database busy; waiting to reconnect.");
        }
        if (!closed) await sleep(Math.min(2_000, 100 * 2 ** Math.min(busyAttempts - 1, 5)));
      }
    }
    if (failure) throw failure;
  } catch (error) {
    if (!isRoomGone(error)) throw error;
    reportRoomClosed();
  } finally {
    await chatActions.current?.close();
    output.off("resize", onResize);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    process.off("SIGINT", onInterrupt);
    process.off("exit", restore);
    process.off("uncaughtExceptionMonitor", restore);
    stop();
    await pendingInvite;
    if (fullscreen && exitReason) output.write(`${exitReason}\n`);
    else if (inline && exitReason) output.write(`\r\u001b[2K${exitReason}\n`);
    try {
      await runtime.commands.flushWakes(roomId);
    } catch {
      // Pending wakes remain durable; cleanup must not replace the real error.
    }
    if (consoleState) {
      consoleState.last_seen.set(roomId, Math.max(viewedSeq, consoleState.last_seen.get(roomId) ?? 0));
      if (editor) consoleState.drafts.set(roomId, editor.draft.line);
    }
    // A switching console stays a member so agents here can still reply to it;
    // the caller leaves every visited room when chat exits.
    if (!switchTarget) {
      try {
        runtime.commands.leaveRoom(identity, { room_id: roomId });
      } catch {
        // The room may already be gone; leaving is best-effort on exit.
      }
    }
  }
  return switchTarget ? { kind: "switch", room: switchTarget } : { kind: "quit" };
}


// Short names for the strip: `root` for the repository room, else the
// declared name or basename, lengthened to the shortest unique path suffix
// when two rooms share it (`web/api`, `svc/api`).
export function uniqueRoomNames(rooms: ReadonlyArray<Pick<PathRoom, "room_id" | "canonical_path">>, anchor: string): Map<string, string> {
  const names = new Map<string, string>();
  const base = (room: Pick<PathRoom, "canonical_path">) => room.canonical_path === anchor ? "root" : roomShortName(room);
  const counts = new Map<string, number>();
  for (const room of rooms) counts.set(base(room), (counts.get(base(room)) ?? 0) + 1);
  for (const room of rooms) {
    let name = base(room);
    if ((counts.get(name) ?? 0) > 1 && name !== "root") {
      const parts = path.relative(anchor, room.canonical_path).split(path.sep);
      for (let take = 2; take <= parts.length; take++) {
        name = parts.slice(-take).join("/");
        const suffix = name;
        if (rooms.filter((other) => other.canonical_path.endsWith(`${path.sep}${suffix.split("/").join(path.sep)}`)).length === 1) break;
      }
    }
    names.set(room.room_id, name);
  }
  return names;
}

function isRoomGone(error: unknown): boolean {
  return error instanceof ProtocolError && error.code === "room_not_found";
}

type CursorQueryInput = Readable & { isRaw?: boolean; setRawMode?: (raw: boolean) => void };

// Asks the terminal for the cursor row (DSR 6). Resolves null when the input
// is not a raw-capable TTY or no report arrives in time, so callers keep the
// unpadded layout rather than guessing.
export function queryCursorRow(input: Readable, output: NodeJS.WritableStream, timeoutMs = 200): Promise<number | null> {
  const raw = input as CursorQueryInput;
  if (typeof raw.setRawMode !== "function") return Promise.resolve(null);
  const wasRaw = Boolean(raw.isRaw);
  raw.setRawMode(true);
  return new Promise((resolve) => {
    let buffer = "";
    const finish = (row: number | null) => {
      clearTimeout(timer);
      input.off("data", onData);
      input.pause();
      if (!wasRaw) raw.setRawMode?.(false);
      resolve(row);
    };
    const onData = (data: Buffer | string) => {
      buffer += data.toString();
      const report = /\u001b\[(\d+);\d+R/.exec(buffer);
      if (report) finish(Number(report[1]));
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    input.on("data", onData);
    input.resume();
    output.write("\u001b[6n");
  });
}
