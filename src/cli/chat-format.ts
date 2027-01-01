import stringWidth from "string-width";
import { isHumanDirected } from "../human-attention.js";
import { hasEmbeddedNul, safeBodyPreview } from "../message-limits.js";
import { describeAttachment, payloadAttachments } from "../attachments.js";
import {
  HUMAN_CHAT_SESSION_KIND,
  type AgentId,
  type HeldRecipient,
  type LostMember,
  type RoomEvent,
  type RoomMember
} from "../types.js";
import { describeLossCauseShort, isDormant, LOST_MEMBER_RECOVERY } from "../lost-member.js";
import { highlightChatBody } from "./chat-highlight.js";
import { agentColorIndex, agentStyle, themeStyle, type ChatColorMode } from "./theme.js";
import { ageMs, durationLabel, waitingLabel } from "../server/worker-attention.js";

export type ChatInput =
  | { kind: "empty" }
  // to lists every @name selector in the message; empty means broadcast.
  | { kind: "send"; to: string[]; body: string; interrupt: boolean }
  | { kind: "command"; name: string; args: string }
  | { kind: "error"; message: string };

export interface ChatFormatContext {
  self_agent_id: AgentId;
  name_of: (agentId: AgentId) => string;
  membership_name_of?: (agentId: AgentId) => string;
  color: boolean;
  color_mode?: ChatColorMode;
  show_turn_events: boolean;
  now?: Date;
  /**
   * When the console opened. Activity from before that day is history; the
   * cutoff stays put while the console runs, so midnight never greys out the
   * live conversation. Without it, `now` sets the cutoff.
   */
  opened_at?: Date;
  history_before?: string;
  /** Pending pins retain their normal colors across restarts and dates. */
  dim_history?: boolean;
  // A single-cell delivery icon for one recipient of a message, if tracked.
  delivery_icon?: (event: RoomEvent, agentId: AgentId) => string | undefined;
  pin_link?: (eventSeq: number) => string;
  excluded_events?: ReadonlySet<number>;
  /** The message an unread review landed on; it takes the selected-row background. */
  focused_event?: number;
  human_acknowledged?: (event: RoomEvent) => boolean;
  tracks_delivery?: (event: RoomEvent) => boolean;
}

const ANSI_PATTERN =
  // CSI, OSC (BEL or ST terminated), and single-character escape sequences.
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

// Message bodies and names are written by other processes; strip escape and
// control sequences so a peer cannot repaint or hijack the operator terminal.
export function sanitizeChatText(text: string): string {
  return text
    .replace(ANSI_PATTERN, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(CONTROL_PATTERN, "");
}

export function parseChatInput(line: string): ChatInput {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return { kind: "empty" };
  }

  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    const text = trimmed.startsWith("//") ? trimmed.slice(1) : trimmed;
    return parseMessage(text, false);
  }

  const [rawName] = trimmed.slice(1).split(/\s+/);
  const name = rawName.toLowerCase();
  const args = trimmed.slice(1 + rawName.length).trim();

  switch (name) {
    case "to":
    case "dm":
    case "msg": {
      // The first word names the recipient with or without a leading @.
      const selector = args.split(/\s+/, 1)[0] ?? "";
      if (!selector || selector.startsWith("@")) {
        return parseMessage(args, false, true);
      }
      return parseMessage(`@${args}`, false, true);
    }
    case "all":
    case "room":
      return args.length > 0
        ? { kind: "send", to: [], body: args, interrupt: false }
        : { kind: "error", message: `Usage: /${name} <message>` };
    case "interrupt":
    case "int":
      return args.length > 0
        ? parseMessage(args, true)
        : { kind: "error", message: "Usage: /interrupt [@agent] <message>" };
    default:
      return { kind: "command", name, args };
  }
}

// A mention is @name at the start of the text or after a non-word character,
// so email addresses (a@b.com) stay plain text. Mentions inside `code` spans
// are ignored. Trailing punctuation (@codex, @claude:) is not part of the name.
// !@name marks the whole message as an interrupt; a bare !@ interrupts without
// naming anyone. @everyone (or @all) addresses every agent in the room.
const NAME = "[\\p{L}\\p{N}_][\\p{L}\\p{N}_:.-]*";
const MENTION_PATTERN = new RegExp(`(^|[^\\p{L}\\p{N}_@.!])(!?)@(${NAME})?`, "gu");
const LEADING_MENTIONS = new RegExp(`^(?:!?@(?:${NAME})?[,;:]?(?:\\s+|$))+`, "u");
const ADJACENT_MENTIONS = new RegExp(`(?:^|[^\\p{L}\\p{N}_@.!])!?@${NAME}!?@`, "u");
export const EVERYONE_SELECTORS: readonly string[] = ["everyone", "all"];

/** Read the initial address list without treating mentions in message prose as recipients. */
export function extractLeadingMentionSelectors(text: string): string[] {
  const leading = LEADING_MENTIONS.exec(text.trimStart())?.[0] ?? "";
  const selectors: string[] = [];
  for (const match of leading.matchAll(MENTION_PATTERN)) {
    const selector = (match[3] ?? "").replace(/[.:-]+$/, "").toLowerCase();
    if (selector && !selectors.includes(selector)) selectors.push(selector);
  }
  return selectors;
}

function parseMessage(text: string, interrupt: boolean, requireRecipient = false): ChatInput {
  const withoutCode = text.replace(/`[^`]*`/g, (span) => " ".repeat(span.length));
  if (ADJACENT_MENTIONS.test(withoutCode)) {
    return { kind: "error", message: "Separate mentions with spaces, like @claude @codex." };
  }
  const selectors: string[] = [];
  let urgent = interrupt;
  let mentioned = false;
  for (const match of withoutCode.matchAll(MENTION_PATTERN)) {
    const bang = match[2] === "!";
    const selector = (match[3] ?? "").replace(/[.:-]+$/, "").toLowerCase();
    if (!bang && !selector) continue;
    mentioned = true;
    if (bang) urgent = true;
    if (selector && !selectors.includes(selector)) selectors.push(selector);
  }
  if (/^!?@/.test(text) && !mentioned) {
    return { kind: "error", message: "Usage: @agent <message>" };
  }
  if (requireRecipient && selectors.length === 0) {
    return { kind: "error", message: "Usage: /to <agent> <message>" };
  }
  const body = text.replace(LEADING_MENTIONS, "").trim();
  if (body.length === 0) {
    return { kind: "error", message: "Usage: @agent <message>" };
  }
  return { kind: "send", to: selectors, body, interrupt: urgent };
}

// Resolves every selector before anything is sent, so one typo can't deliver a
// message to only some of the intended recipients.
/** A held recipient, as chat tells the sender; it never claims the notice reached the model. */
export function describeHeldRecipient(name: string, held: HeldRecipient): string {
  if (held.notice === "recovered") return `${name} has rejoined; it reads the message from the room.`;
  const notice = {
    injected: "it was told to run tt join",
    queued: "a notice to run tt join is queued for it",
    ambiguous: "a notice may have reached it",
    already_sent: "a recovery notice is already pending",
    process_not_running: "its process is not running",
    process_unknown: "its process can't be checked",
    unreachable: "it can't be notified"
  } as const;
  return `${name} lost its membership; the message waits for it to rejoin` +
    (held.notice ? ` (${notice[held.notice]}).` : ".");
}

/** Dormant and lost members for /who: still listed, with why and how long, and how they come back. */
export function describeLostMembers(lost: readonly LostMember[], nameOf: (agentId: AgentId) => string, now: Date): string | null {
  if (!lost.length) return null;
  const list = (members: readonly LostMember[]) => members.map((member) =>
    `${nameOf(member.agent_id)} ${formatDuration(now, member.lost_at)} (${describeLossCauseShort(member)})`).join(", ");
  const dormant = lost.filter(isDormant);
  const gone = lost.filter((member) => !isDormant(member));
  return [dormant.length ? `Dormant: ${list(dormant)}.` : null, gone.length ? `Lost, recoverable: ${list(gone)}.` : null,
    LOST_MEMBER_RECOVERY].filter(Boolean).join(" ");
}

export function resolveChatRecipients(
  selectors: string[],
  members: RoomMember[],
  selfAgentId: AgentId
): { agent_ids: AgentId[] } | { error: string; unmatched: string[] } {
  const agentIds: AgentId[] = [];
  const unmatched: string[] = [];
  const endedDetails: string[] = [];
  for (const selector of selectors) {
    const resolved = EVERYONE_SELECTORS.includes(selector)
      ? everyoneIn(members, selfAgentId)
      : resolveChatRecipient(selector, members, selfAgentId);
    if ("error" in resolved) {
      unmatched.push(selector);
      const ended = members.filter((member) => member.agent_id !== selfAgentId &&
        member.process_liveness === "gone" &&
        (member.agent_id.toLowerCase().startsWith(selector.toLowerCase()) ||
          member.display_name?.toLowerCase().startsWith(selector.toLowerCase())));
      if (ended.length > 0) endedDetails.push(resolved.error);
      continue;
    }
    for (const agentId of resolved.agent_ids) {
      if (!agentIds.includes(agentId)) agentIds.push(agentId);
    }
  }
  if (unmatched.length > 0) {
    return {
      error: `No room member matches ${unmatched.map((selector) => `'@${selector}'`).join(", ")}.${endedDetails.length > 0 ? ` ${endedDetails.join(" ")}` : ""}`,
      unmatched
    };
  }
  return { agent_ids: agentIds };
}

// Short, human names: the harness prefix ("codex") when it is unique among the
// known agents, otherwise the full agent id so two sessions stay distinguishable.
export function buildNameResolver(
  agentIds: Iterable<AgentId>,
  selfAgentId: AgentId,
  displayNames: ReadonlyMap<AgentId, string> = new Map()
): (agentId: AgentId) => string {
  const ids = [...new Set(agentIds)];
  const prefixCounts = new Map<string, number>();
  for (const id of ids) {
    const prefix = displayNames.get(id) ?? agentPrefix(id);
    prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
  }

  return (agentId) => {
    if (agentId === selfAgentId) {
      return "you";
    }
    const prefix = displayNames.get(agentId) ?? agentPrefix(agentId);
    const count = prefixCounts.get(prefix) ?? 0;
    return sanitizeChatText(count <= 1 ? prefix : agentId);
  };
}

// Keep transcript naming separate from the live roster and mention aliases.
export function trackMembershipNames(): {
  add(events: readonly RoomEvent[]): boolean;
  name(id: AgentId, fallback: (id: AgentId) => string): string;
  clear(): void;
} {
  // Per prefix, remember the first session or that multiple sessions appeared.
  const seen = new Map<string, AgentId | null>();
  return {
    add(events) {
      let changed = false;
      for (const event of events) {
        if (event.event_type !== "join" && event.event_type !== "leave" &&
            event.event_type !== "kick" && event.event_type !== "kick_stop" &&
            event.event_type !== "message_sent") continue;
        for (const id of [event.from_agent_id, event.to_agent_id]) {
          if (!id || id.startsWith("human:") || !id.includes(":")) continue;
          const prefix = agentPrefix(id);
          const previous = seen.get(prefix);
          if (previous === undefined) seen.set(prefix, id);
          else if (previous !== null && previous !== id) {
            seen.set(prefix, null);
            changed = true;
          }
        }
      }
      return changed;
    },
    name: (id, fallback) => seen.get(agentPrefix(id)) === null ? sanitizeChatText(id) : fallback(id),
    clear: () => seen.clear()
  };
}

function agentPrefix(agentId: AgentId): string {
  const index = agentId.indexOf(":");
  return index > 0 ? agentId.slice(0, index) : agentId;
}

export function resolveChatRecipient(
  selector: string,
  members: RoomMember[],
  selfAgentId: AgentId
): { agent_ids: AgentId[] } | { error: string } {
  const lowered = selector.toLowerCase();
  const named = members.filter(
    (member) =>
      member.agent_id !== selfAgentId &&
      (member.agent_id.toLowerCase().startsWith(lowered) ||
        member.display_name?.toLowerCase().startsWith(lowered))
  );
  // Agents whose process has ended can't receive anything; leave them out of
  // fan-out, but say so when they are the only match.
  const matches = named.filter((member) => member.process_liveness !== "gone");
  if (matches.length > 0) {
    return { agent_ids: matches.map((member) => member.agent_id) };
  }
  return named.length > 0
    ? { error: `'${selector}' only matches agents that have ended: ${named.map((member) => member.agent_id).join(", ")}.` }
    : { error: `No room member matches '${selector}'.` };
}

function everyoneIn(
  members: RoomMember[],
  selfAgentId: AgentId
): { agent_ids: AgentId[] } | { error: string } {
  const agents = members.filter(
    (member) =>
      member.agent_id !== selfAgentId &&
      member.session_kind !== HUMAN_CHAT_SESSION_KIND &&
      member.process_liveness !== "gone" &&
      (member.status === "active" || member.process_liveness === "alive")
  );
  return agents.length > 0
    ? { agent_ids: agents.map((member) => member.agent_id) }
    : { error: "No agents are in the room." };
}

export function formatChatEvent(
  event: RoomEvent,
  context: ChatFormatContext
): string | null {
  // While reviewing unread messages, only the one under review reads at full
  // brightness, however old; everything around it is gray. Otherwise history is.
  const historical = context.focused_event !== undefined
    ? event.event_seq !== context.focused_event
    : context.dim_history !== false && isHistoricalChatEvent(event, context);
  const text = formatCurrentChatEvent(event, historical ? { ...context, color: false } : context);
  return text === null || !historical ? text : text.split("\n").map((line) => paint(context, `2;${themeStyle("muted", context.color_mode)}`, line)).join("\n");
}

function formatCurrentChatEvent(event: RoomEvent, context: ChatFormatContext): string | null {
  const time = formatChatTime(event.created_at, context.now);
  const from = event.from_agent_id;
  const to = event.to_agent_id;

  if (event.event_type === "message_sent") {
    const rawBody = event.payload?.body ?? "";
    const rawBytes = Buffer.byteLength(rawBody, "utf8");
    const hasNul = hasEmbeddedNul(rawBody);
    const chatTruncated = hasNul || rawBytes > 8192;
    const body = chatTruncated
      ? safeBodyPreview(rawBody, 1024)
      : sanitizeChatText(rawBody).trimEnd();
    const truncatedNote = chatTruncated
      ? paint(context, "2", `[${rawBytes} bytes${hasNul ? ", contains NUL" : ""} · read full body: tt msg read ${event.event_seq} --in ${event.room_id} --output msg-${event.event_seq}.txt]`)
      : null;
    const payload = event.payload as { recipients?: unknown; sent_to?: unknown; request_id?: unknown; in_reply_to?: unknown } | null;
    const visitor = typeof payload?.request_id === "string" ? `${paint(context, "2", "visitor")} ` : "";
    const sender = event.payload?.keeper_alias ? paint(context, "2", `keeper ${sanitizeChatText(event.payload.keeper_alias)}`)
      : `${visitor}${from ? formatChatAgent(context, from) : "?"}`;
    const listed = Array.isArray(payload?.recipients) ? payload.recipients : payload?.sent_to;
    const recipients = Array.isArray(listed) ? listed.filter((id): id is string => typeof id === "string") : [];
    const named = (id: AgentId) => {
      const icon = context.delivery_icon?.(event, id);
      return icon ? `${formatChatAgent(context, id)} ${icon}` : formatChatAgent(context, id);
    };
    const route = typeof payload?.in_reply_to === "string"
      ? ` ${paint(context, "2", "→")} ${paint(context, "2", `visitor (request ${payload.in_reply_to})`)}`
      : to
      ? ` ${paint(context, "2", "→")} ${named(to)}`
      : recipients.length > 0
        ? ` ${paint(context, "2", "→")} ${recipients.map(named).join(", ")}`
        : "";
    const marker =
      event.payload?.delivery_hint === "interrupt"
        ? ` ${paint(context, `1;${themeStyle("error", context.color_mode)}`, "‼ interrupt")}`
        : "";
    const resolves = event.payload?.resolves;
    const resolution = resolves && /^B[1-9]\d*$/.test(resolves) ? ` ${paint(context, "2", `resolves ${resolves}`)}` : "";
    const actor = event.payload?.dependency_actor ? ` via ${sanitizeChatText(event.payload.dependency_actor)}` : "";
    const header = `${sender}${actor}${route}${marker}${resolution}  ${paint(context, "2", time)}`;
    const styled = context.color
      ? highlightChatBody(body, { paint: (code, text) => paint(context, code, text), agent_color: agentColor,
        agent_style: name => agentStyle(name, context.color_mode), color_mode: context.color_mode })
      : body;
    const images = payloadAttachments(event.payload).map((attachment, index) =>
      paint(context, themeStyle("path", context.color_mode), describeAttachment(attachment, index)));
    const lines = body.length > 0 ? styled.split("\n") : [];
    if (truncatedNote) lines.push(truncatedNote);
    const rendered = [header, ...[...lines, ...images].map((line) => `  ${line}`)];
    const focused = context.focused_event === event.event_seq;
    if (context.color && (focused || isHumanDirected(event) && !context.human_acknowledged?.(event))) {
      const background = `\u001b[${themeStyle(focused ? "selection" : "attention", context.color_mode, true)}m`;
      return rendered.map(line => background + line.replace(/\u001b\[0m/g, `\u001b[0m${background}`) + "\u001b[0m").join("\n");
    }
    return rendered.join("\n");
  }

  const system = describeSystemEvent(event, context);
  if (!system) {
    return null;
  }
  const actor = event.payload?.keeper_alias ? `keeper ${sanitizeChatText(event.payload.keeper_alias)} · ` : "";
  return paint(context, "2", `· ${actor}${system}  ${time}`);
}

function describeSystemEvent(
  event: RoomEvent,
  context: ChatFormatContext
): string | null {
  const name = (agentId: AgentId | null) =>
    agentId ? context.name_of(agentId) : "someone";

  const memberName = (agentId: AgentId | null) =>
    agentId ? (context.membership_name_of?.(agentId) ?? name(agentId)) : "someone";
  switch (event.event_type) {
    case "join":
      return event.reason === "recovered"
        ? `${memberName(event.from_agent_id)} recovered its membership`
        : `${memberName(event.from_agent_id)} joined`;
    case "leave":
      // The session may still be open; messages to it wait for it to rejoin.
      return event.reason === "member_lost"
        ? `${memberName(event.from_agent_id)} lost its membership: its harness reported the session ended`
        : `${memberName(event.from_agent_id)} left`;
    case "kick":
      return `${memberName(event.to_agent_id)} was removed by ${name(event.from_agent_id)}`;
    case "kick_stop":
      return `${memberName(event.to_agent_id)} · ${sanitizeChatText(event.reason ?? "Stop result recorded")}`;
    case "invite": {
      const target = event.invite
        ? `${event.invite.harness === "antigravity" ? "agy" : event.invite.harness} (${event.invite.mode})`
        : "an agent";
      return `${name(event.from_agent_id)} invited ${target}`;
    }
    case "close":
      return "room closed";
    case "keeper_changed":
      return sanitizeChatText(event.payload?.body ?? "Keeper changed");
    case "room_closing":
      return sanitizeChatText(event.payload?.body ?? "Room is closing");
    case "room_parked":
      return sanitizeChatText(`${name(event.from_agent_id)} parked${event.payload?.body ? ` · ${event.payload.body}` : ""}`);
    case "room_stopping":
      return sanitizeChatText(event.payload?.body ?? "Room is stopping");
    case "room_down":
      return "Room is down · /up to reopen · /who for the stop summary";
    case "room_down_cancelled":
      return "Room shutdown cancelled";
    case "room_reopened":
    case "room_resumed": {
      if (event.payload?.blocker_review_count && event.payload.body) return sanitizeChatText(event.payload.body);
      if (event.event_type === "room_resumed") return "Room resumed";
      return event.reason === "explicit_join" || event.payload?.body === "explicit_join"
        ? `Room reopened by ${sanitizeChatText(name(event.from_agent_id))}` : "Room reopened";
    }
    case "goal_confirmed":
      return event.goal ? `${event.goal.goal_id} reconfirmed · /goals` : null;
    case "goal_updated":
      return event.goal ? `${event.goal.goal_id} edited by ${sanitizeChatText(name(event.from_agent_id))} · /goals` : null;
    case "blocker_confirmed":
      return event.blocker ? `${event.blocker.blocker_id} reconfirmed · /blockers` : null;
    case "room_handoff_saved":
      return `${sanitizeChatText(name(event.from_agent_id))} saved a handoff story · /handoff`;
    case "room_moved":
      return `${sanitizeChatText(event.payload?.body ?? "Room moved")} · /rooms`;
    case "worker_attention":
    case "worker_held":
      return `${sanitizeChatText(event.payload?.body ?? "A server worker is held")} · /who`;
    case "worker_steered":
      return `${sanitizeChatText(event.payload?.body ?? "A server worker steer settled")} · /who`;
    case "worker_approval_denied":
      return sanitizeChatText(event.payload?.body ?? "A server worker's tool request was refused");
    case "worker_interrupted":
      return `${sanitizeChatText(event.payload?.body ?? "A server worker was interrupted")} · /who`;
    case "pane_handoff":
      return `${sanitizeChatText(event.payload?.body ?? "A headless worker moved to a pane")} · /who`;
    case "room_idle_check":
      return `${sanitizeChatText(event.payload?.body ?? "Idle room progress check")} · /goals`;
    case "room_idle_wait":
      return `${sanitizeChatText(event.payload?.body ?? "Idle wait recorded")} · /goals`;
    case "room_idle_escalated":
      return `${sanitizeChatText(event.payload?.body ?? "Idle room escalated to keeper")} · /goals`;
    case "session_superseded":
      return context.show_turn_events
        ? `${name(event.to_agent_id ?? event.from_agent_id)} restarted its session`
        : null;
    default:
      break;
  }

  if (!context.show_turn_events) {
    return null;
  }

  const summary = event.handoff?.status
    ? `: ${truncate(sanitizeChatText(event.handoff.status).split("\n")[0], 120)}`
    : "";
  switch (event.event_type) {
    case "claim":
      return `${name(event.to_agent_id)} took the stick (turn ${event.turn_id})`;
    case "release":
      return `${name(event.from_agent_id)} released the stick${summary}`;
    case "pass":
      return event.to_agent_id
        ? `${name(event.from_agent_id)} passed the stick to ${name(event.to_agent_id)}${summary}`
        : `${name(event.from_agent_id)} passed the stick${summary}`;
    case "takeover":
      return `${name(event.to_agent_id)} took over the stick${event.reason ? ` (${sanitizeChatText(event.reason)})` : ""}`;
    case "reservation_expired":
      return `reservation for ${name(event.to_agent_id ?? event.from_agent_id)} expired`;
    default:
      return null;
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function chatDayLabel(iso: string, now: Date): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "Unknown date";
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  if (day(date) === day(now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day(date) === day(yesterday)) return "Yesterday";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function formatChatTime(iso: string, now?: Date): string {
  const clock = formatClock(iso);
  if (!now || clock === "--:--") return clock;
  const day = chatDayLabel(iso, now);
  return day === "Today" ? clock : `${day} at ${clock}`;
}

export function isHistoricalChatEvent(event: RoomEvent, context: ChatFormatContext): boolean {
  const timestamp = Date.parse(event.created_at);
  const anchor = context.opened_at ?? context.now;
  const today = anchor && new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()).getTime();
  return (today !== undefined && timestamp < today) ||
    (context.history_before !== undefined && timestamp < Date.parse(context.history_before));
}

// A long pause followed by a join is a conversation boundary, not evidence
// that an idle harness has died. Presence is handled separately by the roster.
export const CHAT_CONVERSATION_GAP_MS = 4 * 60 * 60 * 1000;

export function isChatConversationActivity(event: RoomEvent): boolean {
  return !(event.event_type === "leave" && event.reason === "process_ended");
}

export function startsChatConversation(previous: RoomEvent | undefined, event: RoomEvent): boolean {
  return previous !== undefined && event.event_type === "join" &&
    Date.parse(event.created_at) - Date.parse(previous.created_at) >= CHAT_CONVERSATION_GAP_MS;
}

export function chatSectionLabel(event: RoomEvent, context: ChatFormatContext): string {
  const day = chatDayLabel(event.created_at, context.now ?? new Date());
  return isHistoricalChatEvent(event, context) ? `Earlier activity · ${day}` : day;
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "--:--";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatChatAgent(
  context: ChatFormatContext,
  agentId: AgentId
): string {
  return paint(
    context,
    `1;${agentStyle(agentId, context.color_mode)}`,
    context.name_of(agentId)
  );
}

export function agentColor(agentId: AgentId): number {
  return agentColorIndex(agentId);
}

function paint(context: ChatFormatContext, code: string, text: string): string {
  return context.color ? `\u001b[${code}m${text}\u001b[0m` : text;
}

export interface BusyMemberInfo {
  label: string | null;
  since: string | null;
  queued: number;
  oldest_at?: string | null;
}

export interface ChatStatusInput {
  members: RoomMember[];
  owner: AgentId | null;
  owner_since: string | null;
  reserved_for: AgentId | null;
  now: Date;
  columns: number;
  interrupt_statuses?: ReadonlyMap<AgentId, string>;
  /** Members whose harness reported the session ended; each can still rejoin. */
  lost_members?: readonly LostMember[];
  busy_members?: ReadonlyMap<AgentId, BusyMemberInfo>;
  lifecycle?: string | null;
}

export const ROSTER_LEGEND = "Footer: click +N or run /who to see more members.";

function rosterStateStyle(mode: ChatColorMode | undefined, label: string): string {
  switch (label) {
    case "idle":
    case "away":
    case "standby":
      return "2";
    case "active":
      return themeStyle("ok", mode);
    case UNREACHABLE_STATE:
      return themeStyle("warn", mode);
    case "lost":
      return themeStyle("error", mode);
    default:
      return themeStyle("accent", mode);
  }
}

function compactFooterName(name: string, width: number): string {
  if (stringWidth(name) <= width) return name;
  let short = "";
  for (const { segment } of new Intl.Segmenter().segment(name)) {
    if (stringWidth(short + segment) >= width) break;
    short += segment;
  }
  return short + "…";
}

// The holder and next member take priority over routine statuses and overflow.
export function formatChatStatus(
  input: ChatStatusInput,
  context: ChatFormatContext,
  onMember?: (agent_id: string, start: number, end: number) => void,
  onOverflow?: (start: number, end: number) => void
): string {
  const budget = Math.max(0, input.columns - 1);
  if (input.lifecycle) return paint(context, "2", input.lifecycle.slice(0, budget));
  const agents = input.members.filter(member => member.session_kind !== HUMAN_CHAT_SESSION_KIND &&
    (member.process_liveness !== "gone" || member.agent_id === input.owner || member.agent_id === input.reserved_for))
    .sort((left, right) => rankMember(left, input) - rankMember(right, input));
  const segments = [...agents.map(member => {
    const pinned = member.agent_id === input.owner || member.agent_id === input.reserved_for;
    const label = member.agent_id === input.owner ? "holding" : member.agent_id === input.reserved_for ? "next"
      : input.interrupt_statuses?.get(member.agent_id) ?? input.busy_members?.get(member.agent_id)?.label
      ?? describeMemberState(member, input).split(" ", 1)[0];
    return { id: member.agent_id, pinned, label };
  }), ...(input.lost_members ?? []).filter(lost => !agents.some(member => member.agent_id === lost.agent_id))
    .map(lost => ({ id: lost.agent_id, pinned: false, label: "lost" }))];
  const nameOf = (id: AgentId) => sanitizeChatText(context.name_of(id)).replace(/\s+/g, " ");
  const separator = " · ";
  const pinned = segments.filter(segment => segment.pinned);
  const hidden = segments.length - pinned.length;
  const reservedOverflow = pinned.length && hidden ? stringWidth(separator + `+${hidden}`) : 0;
  const pinnedLabelWidth = Math.max(0, pinned.length - 1) * separator.length
    + pinned.reduce((sum, segment) => sum + stringWidth(segment.label) + 1, 0);
  // Keep enough cells for +N even if long pinned names could fill the entire row.
  // On a pane too narrow to fit both, give the stick roles the available space.
  const pinnedBudget = budget - reservedOverflow >= pinnedLabelWidth + pinned.length ? budget - reservedOverflow : budget;
  const pinnedWidth = Math.max(1, Math.floor((pinnedBudget - pinnedLabelWidth) / Math.max(pinned.length, 1)));
  const compactPinned = pinnedLabelWidth + pinned.reduce((sum, segment) => sum + stringWidth(nameOf(segment.id)), 0) > pinnedBudget;
  let result = "";
  let width = 0;
  for (const [index, segment] of segments.entries()) {
    const gap = width > 0 ? separator : "";
    const name = segment.pinned && compactPinned ? compactFooterName(nameOf(segment.id), pinnedWidth) : nameOf(segment.id);
    const length = stringWidth(name + " " + segment.label);
    const remaining = segments.length - index - 1;
    const overflow = remaining > 0 && !segment.pinned ? stringWidth(separator + `+${remaining}`) : 0;
    if (width + gap.length + length + overflow > budget) {
      const more = `+${segments.length - index}`;
      const start = width + gap.length;
      if (start + more.length <= budget) {
        onOverflow?.(start, start + more.length);
        result += paint(context, "2", gap + more);
      }
      break;
    }
    const start = width + gap.length;
    onMember?.(segment.id, start, start + length);
    result += paint(context, "2", gap) + formatChatAgent({ ...context, name_of: () => name }, segment.id)
      + paint(context, rosterStateStyle(context.color_mode, segment.label), " " + segment.label);
    width = start + length;
  }
  return result;
}

export function chatTextWidth(text: string): number {
  return stringWidth(text);
}

function rankMember(member: RoomMember, input: ChatStatusInput): number {
  if (member.agent_id === input.owner) return 0;
  if (member.agent_id === input.reserved_for) return 1;
  if (input.busy_members?.get(member.agent_id)?.label) return 2;
  return member.status === "active" ? 3 : 4;
}

export const UNREACHABLE_STATE = "unreachable";

// A running member that no message can start a turn for (no live wait, no
// native wake route, no cmux standby) and that has never checked in for
// messages. A member between waits, or one in standby, has its messages held.
export function isUnreachableMember(member: RoomMember): boolean {
  return member.wakeable === false && member.checks_in !== true && !member.standby_transport &&
    member.session_kind !== HUMAN_CHAT_SESSION_KIND &&
    member.process_liveness !== "gone" && (member.status === "active" || member.process_liveness === "alive");
}

// Nothing wakes this member now, but it reads held messages when it next checks in.
export function isHeldMember(member: RoomMember): boolean {
  return member.wakeable === false && member.checks_in === true && member.process_liveness !== "gone";
}

export function describeUnreachableRemedy(names: readonly string[]): string {
  return `Unreachable: ${names.join(", ")}. Nothing wakes ${names.length === 1 ? "it" : "them"} for a message; ` +
    `in ${names.length === 1 ? "its pane" : "each one's pane"}, run \`tt standby --json\` or keep \`tt wait --park --json\` running.`;
}

export function describeMemberState(
  member: RoomMember,
  input: ChatStatusInput
): string {
  const interruptStatus = input.interrupt_statuses?.get(member.agent_id);
  if (interruptStatus) return interruptStatus;
  const busy = input.busy_members?.get(member.agent_id);
  const queue = busy && waitingLabel(busy.queued, busy.oldest_at, input.now);
  const queuedSuffix = queue ? ` (${queue})` : "";
  if (member.agent_id === input.owner) {
    const base = input.owner_since
      ? `holding ${formatDuration(input.now, input.owner_since)}`
      : "holding";
    return `${base}${queuedSuffix}`;
  }
  if (member.agent_id === input.reserved_for) {
    return `up next${queuedSuffix}`;
  }
  if (busy?.label) {
    const base = busy.since
      ? `${busy.label} ${busy.label === "tool" ? durationLabel(ageMs(busy.since, input.now.getTime())) : formatDuration(input.now, busy.since)}`
      : busy.label;
    return `${base}${queuedSuffix}`;
  }
  if (isUnreachableMember(member)) return UNREACHABLE_STATE;
  if (member.standby_transport) {
    return `standby${queuedSuffix}`;
  }
  if (member.status !== "active" && member.process_liveness !== "alive") {
    return "away";
  }
  const idleMs = input.now.getTime() - Date.parse(member.last_seen_at);
  return idleMs < 60_000
    ? `active${queuedSuffix}`
    : `idle ${formatDuration(input.now, member.last_seen_at)}${queuedSuffix}`;
}

export function formatDuration(now: Date, sinceIso: string): string {
  const seconds = Math.max(
    0,
    Math.floor((now.getTime() - Date.parse(sinceIso)) / 1000)
  );
  if (Number.isNaN(seconds)) return "?";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export interface RoomStripEntry {
  name: string;
  /** Unread messages addressed to this console. */
  directed: number;
}

// Other rooms in the repository, most urgent first: `#api 1@ · #web · #docs`.
// `@` counts unread messages addressed to you; other traffic is not counted.
// The labelled form, `other rooms: #api 1 for you · #web`, says what the strip
// is; the header falls back to the compact form when it does not fit.
export function formatRoomStrip(entries: readonly RoomStripEntry[], context: ChatFormatContext,
  labelled = false): string {
  if (!entries.length) return "";
  const rooms = [...entries]
    .sort((left, right) => right.directed - left.directed || left.name.localeCompare(right.name))
    .map((entry) => {
      const name = `#${sanitizeChatText(entry.name).replace(/\s+/g, "-")}`;
      const badge = labelled ? `${entry.directed} for you` : `${entry.directed}@`;
      if (entry.directed > 0) return paint(context, `1;${themeStyle("warn", context.color_mode)}`, `${name} ${badge}`);
      return paint(context, "2", name);
    })
    .join(paint(context, "2", " · "));
  return labelled ? paint(context, "2", "other rooms: ") + rooms : rooms;
}
