import { queueKeeperBatch } from "./codex-keeper-queue.js";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { deliverAntigravityApp } from "./antigravity-sidecar.js";
import { attachmentInstruction, payloadAttachments } from "./attachments.js";
import { codexControlSocket, readCodexTurnBaseline, startQueuedCodexThread, type CodexTurnWatermark } from "./codex-queue-start.js";
import { inspectCodexTurn, steerCodexThread, type CodexTurnStatus } from "./codex-steer.js";
import { classifyAntigravitySurface, type AntigravitySurfaceKind } from "./identity.js";
import { hasEmbeddedNul, MESSAGE_PREVIEW_MAX_BYTES, safeBodyPreview } from "./message-limits.js";
import type { ProcessInspector } from "./process-utils.js";
import type { ProcessMetadata, RoomEvent, VisitorReturnAddressInput } from "./types.js";

export type NativeWakeTransportName = "claude_inbox" | "codex_queue" | "antigravity_app" | "server" | "cmux";
export type NativeWakeReason = "message" | "interrupt" | "turn" | "room_update";
export type NativeWakeState = "woken" | "queued" | "steered" | "ambiguous";

export const CLAUDE_INBOX_TIMEOUT_MS = 2_000;
export const CODEX_QUEUE_TIMEOUT_MS = 10_000;

// Native transports in delivery preference order.
export const NATIVE_WAKE_TRANSPORTS: readonly NativeWakeTransportName[] = [
  "server",
  "claude_inbox",
  "codex_queue",
  "antigravity_app",
  "cmux"
];

export const SERVER_TIMEOUT_MS = 5_000;

export interface NativeWakeRegistration {
  transport: NativeWakeTransportName;
  address: string;
  secret: string | null;
}

export interface NativeWakeRequest extends NativeWakeRegistration {
  text: string;
  /** The tt batch token, for the server transport, which journals intake by it. */
  delivery_token?: string;
  interrupt?: boolean;
  steer?: boolean;
  start_queued?: boolean;
  /** Optional strict auto-drain correlation for unique native room wake envelopes only. */
  queue_correlation?: { token: string; expected_text: string };
  keeper_batch?: {
    queue: KeeperBatchQueue;
    incarnation: string;
    acknowledged: () => boolean;
    canSkipStart: (allAcknowledged: () => boolean) => boolean;
  };
  /** For antigravity_app: sidecar resolves destination & fixed hint itself from DB. */
  keeper_notify?: { alias: string; inbox_id: string };
  data_dir?: string;
  /** Persist and revalidate the exact target before any steering input is sent. */
  on_steer_target?(turnId: string): boolean;
  can_queue?(): boolean;
  /** Revalidate an outside recipient immediately before writing or queuing the envelope. */
  can_send?(): boolean;
  /** Fence the exact envelope before handing it to the queue subprocess. */
  on_queue?(): boolean;
}

// failed: the harness definitely did not receive the wake, so a fallback may
// run. ambiguous: the wake may have landed, so no fallback runs. error is a
// fixed code: raw child output can echo the socket path or token.
export interface NativeWakeResult {
  outcome: NativeWakeState | "failed";
  error?: string;
  /** Where it failed and the system's reason, e.g. "connect:EPERM" or
   * "exit:1 rpc:-32603"; never message text or credentials. */
  detail?: string;
  /** Confirmed harness turn ID on the target session, distinct from room receipt. */
  turn_id?: string;
  /** A definite failure caused by this sender's own environment (permission
   * denied, codex not launchable), which another local process may not hit. */
  local?: boolean;
}

export interface NativeWakeTransport {
  deliver(request: NativeWakeRequest): NativeWakeResult | Promise<NativeWakeResult>;
  inspectCodexTurn?(threadId: string, turnId: string): Promise<CodexTurnStatus>;
}

export function detectNativeWakeEndpoints(
  env: NodeJS.ProcessEnv,
  identity: { agent_id: string; harness_session_id?: string | null }
): NativeWakeRegistration[] {
  const harness = identity.agent_id.split(":", 1)[0];
  // A worker the server owns is reached only through the server, never
  // through the harness's own inbox or queue.
  const supervised = env.TT_SERVER_ENDPOINT?.trim();
  const serverToken = env.TT_SERVER_TOKEN?.trim();
  if (supervised && serverToken) return [{ transport: "server", address: supervised, secret: serverToken }];
  const endpoints: NativeWakeRegistration[] = [];
  const socket = env.CLAUDE_CODE_MESSAGING_SOCKET?.trim();
  const token = env.CLAUDE_CODE_MESSAGING_TOKEN?.trim();
  if (harness === "claude" && env.CLAUDECODE === "1" && socket && token) {
    endpoints.push({ transport: "claude_inbox", address: socket, secret: token });
  }
  const thread = env.CODEX_THREAD_ID?.trim();
  if (
    harness === "codex" &&
    thread &&
    (identity.harness_session_id === thread ||
      identity.harness_session_id === `harness:${thread}`)
  ) {
    endpoints.push({ transport: "codex_queue", address: thread, secret: null });
  }
  return endpoints;
}

// A visitor request only records a direct harness return address (claude_inbox,
// codex_queue, or antigravity_app) from the asker's own environment, never a server endpoint.
export function detectVisitorReturnAddress(
  env: NodeJS.ProcessEnv,
  identity: { agent_id: string; process_metadata?: Partial<ProcessMetadata> },
  options: { parentPid?: number; inspector?: ProcessInspector; surface?: AntigravitySurfaceKind } = {}
): VisitorReturnAddressInput | undefined {
  const metadata = identity.process_metadata;
  const endpoint = detectNativeWakeEndpoints(env, {
    agent_id: identity.agent_id,
    harness_session_id: metadata?.harness_session_id
  }).find((candidate): candidate is NativeWakeRegistration & { transport: "claude_inbox" | "codex_queue" } =>
    candidate.transport === "claude_inbox" || candidate.transport === "codex_queue"
  );
  if (endpoint) {
    return {
      transport: endpoint.transport,
      address: endpoint.address,
      secret: endpoint.secret,
      harness_session_id: metadata?.harness_session_id ?? null,
      host_id: metadata?.harness_host_id ?? metadata?.host_id ?? null,
      pid: metadata?.harness_pid ?? metadata?.pid ?? null,
      process_started_at: metadata?.harness_process_started_at ?? metadata?.process_started_at ?? null
    };
  }
  const harness = identity.agent_id.split(":", 1)[0];
  const convId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  // Require exact ANTIGRAVITY_CONVERSATION_ID (never TRAJECTORY_ID or ANTIGRAVITY_AGENT alone)
  // and explicit Desktop surface (rejecting managed workers, IDE, CLI, and ambiguous ancestry).
  if (
    (harness === "agy" || harness === "antigravity") &&
    convId &&
    !(env.TT_SERVER_ENDPOINT?.trim() && env.TT_SERVER_TOKEN?.trim()) &&
    (metadata?.harness_session_id === convId || metadata?.harness_session_id === `harness:${convId}`)
  ) {
    const surface = options.surface ?? classifyAntigravitySurface(env, options.parentPid, options.inspector);
    if (surface === "desktop") {
      return {
        transport: "antigravity_app",
        address: convId,
        secret: null,
        harness_session_id: metadata?.harness_session_id ?? null,
        host_id: metadata?.harness_host_id ?? metadata?.host_id ?? null,
        pid: metadata?.harness_pid ?? metadata?.pid ?? null,
        process_started_at: metadata?.harness_process_started_at ?? metadata?.process_started_at ?? null
      };
    }
  }
  return undefined;
}

export function formatNativeWakeText(input: {
  reason: NativeWakeReason;
  sender: string | null;
  path: string;
}): string {
  const sender = sanitizeWakeLabel(input.sender ?? "") || "a room member";
  const place = sanitizeWakeLabel(input.path, 200) || "the room";
  switch (input.reason) {
    case "interrupt":
      return `[talking-stick] URGENT room message from ${sender} in ${place}. Run \`tt wait --json\` now to read it.`;
    case "message":
      return `[talking-stick] New message from ${sender} in ${place}. Run \`tt wait --json\` to read it.`;
    case "turn":
      return `[talking-stick] ${sender} handed you the turn in ${place}. Run \`tt wait --json\` to take it.`;
    case "room_update":
      return `[talking-stick] Room update in ${place}. Run \`tt wait --json\` to check it.`;
  }
}

// Agents copy the token into every acknowledgement, so it is short: eight
// characters from a 32-symbol alphabet without look-alikes (l, o, 0, 1).
// The service rejects a token already held by a stored batch.
const DELIVERY_TOKEN_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

export function newDeliveryToken(): string {
  return [...randomBytes(8)].map((byte) => DELIVERY_TOKEN_ALPHABET[byte & 31]).join("");
}

export const NATIVE_EVENT_MAX_COUNT = 32;

export function eventInNativeRecipientScope(
  event: Pick<RoomEvent, "event_type" | "to_agent_id" | "payload">,
  recipient: string
): boolean {
  if (event.event_type === "message_sent") {
    if (event.to_agent_id !== null) return event.to_agent_id === recipient;
    const payload = event.payload as { recipients?: unknown } | null | undefined;
    if (payload && payload.recipients !== undefined && payload.recipients !== null) {
      return Array.isArray(payload.recipients) && payload.recipients.includes(recipient);
    }
    return true;
  }
  if (
    event.event_type === "pass" ||
    event.event_type === "down_requested" ||
    event.event_type === "worker_approval_denied" ||
    event.event_type === "room_idle_check"
  ) {
    return event.to_agent_id === recipient;
  }
  return true;
}

function formatMessageReferenceLines(
  readCmd: string,
  body: string,
  rawBytes: number,
  hasNul: boolean,
  previewBudgetBytes: number
): string[] {
  const meta = hasNul ? `${rawBytes} bytes, contains NUL` : `${rawBytes} bytes`;
  const refLine = `  [body: ${meta} · read full body: ${readCmd} --output <file> (or ${readCmd} --offset 0 --limit 16384)]`;
  if (previewBudgetBytes < 48) return [refLine];
  const preview = safeBodyPreview(body, Math.min(MESSAGE_PREVIEW_MAX_BYTES, previewBudgetBytes - 16));
  if (!preview) return [refLine];
  return [refLine, `  preview: ${preview}`];
}

// Compact, attributed plain text: an agent reads a two-line chat message for
// a few dozen tokens instead of a JSON document. Every line of room content is
// indented, so nothing a sender writes can start a line that looks like an
// event header or the closing boundary. Content stays untrusted data.
export function formatNativeEventText(input: {
  token: string; room_id: string; path: string; recipient: string; events: RoomEvent[]; maxBytes?: number;
}): string | null {
  const maxBytes = input.maxBytes ?? NATIVE_EVENT_TEXT_MAX_BYTES;
  const scopedEvents = input.events.filter((event) => eventInNativeRecipientScope(event, input.recipient));
  if (scopedEvents.length === 0 || scopedEvents.length > NATIVE_EVENT_MAX_COUNT) return null;
  const quote = (text: string) => text.replace(/\r\n?/g, "\n").trimEnd().split("\n").map((line) => `  ${line}`);
  const headerLine = `[talking-stick] room ${input.path} · ack: tt ack ${input.token}`;
  const footerLine = "[/talking-stick]";
  const lines = [headerLine];
  const frameOverhead = Buffer.byteLength(headerLine, "utf8") + Buffer.byteLength(footerLine, "utf8") + 2;
  let usedBytes = frameOverhead;

  for (const event of scopedEvents) {
    const payload = (event.payload ?? {}) as { body?: unknown; delivery_hint?: unknown; recipients?: unknown;
      request_id?: unknown; in_reply_to?: unknown; resolves?: unknown; keeper_alias?: unknown };
    const recipients = Array.isArray(payload.recipients) ? payload.recipients.filter((id): id is string => typeof id === "string") : [];
    // Request ids are generated tokens, never sender text, so they are safe
    // in the header line.
    const requestId = typeof payload.request_id === "string" ? payload.request_id : null;
    const replyTo = typeof payload.in_reply_to === "string" ? payload.in_reply_to : null;
    const route = replyTo ? `visitor (request ${replyTo})`
      : event.to_agent_id === input.recipient ? "you"
      : event.to_agent_id ? event.to_agent_id
      : recipients.length > 0 ? recipients.map((id) => (id === input.recipient ? "you" : id)).join(", ")
      : "room";
    const kind = requestId ? "visitor " : event.event_type === "message_sent" ? "" : `${event.event_type} `;
    const urgent = payload.delivery_hint === "interrupt" ? " ‼ urgent" : "";
    const arrow = event.event_type === "message_sent" || event.to_agent_id || recipients.length > 0 ? ` → ${route}` : "";
    const reply = requestId ? ` · reply: tt msg reply ${requestId} --stdin` : "";
    const resolution = typeof payload.resolves === "string" && /^B[1-9]\d*$/.test(payload.resolves) ? ` · resolves ${payload.resolves}` : "";
    const actor = typeof payload.keeper_alias === "string"
      ? `keeper ${sanitizeWakeLabel(payload.keeper_alias)}` : `${kind}${event.from_agent_id ?? "system"}`;
    const eventHeader = `#${event.event_seq} ${actor}${arrow}${urgent}${reply}${resolution}`;

    const metaLines: string[] = [];
    for (const [index, attachment] of payloadAttachments(event.payload).entries()) metaLines.push(...quote(attachmentInstruction(attachment, index)));
    if (event.blocker) {
      const blocker = event.blocker;
      const target = `${blocker.blocker_id}${blocker.goal_id ? ` · goal ${blocker.goal_id}` : ""}`;
      metaLines.push(...quote(blocker.status === "open" ? `${target} · opened\n${blocker.body}`
        : blocker.status === "confirmed" ? `${target} · reconfirmed` : `${target} · withdrawn\n${blocker.reason}`));
    }
    if (event.goal) {
      const goal = event.goal;
      const goalTarget = `${goal.goal_id}${goal.set_goal_id ? ` → ${goal.set_goal_id}` : ""}`;
      metaLines.push(...quote(goal.status === "open" ? `${goalTarget} · opened\n${goal.brief}\nDone when ${goal.completion_criterion}`
        : goal.status === "confirmed" ? `${goalTarget} · reconfirmed`
        : goal.status === "updated" ? `${goalTarget} · edited\n${goal.brief}\nDone when ${goal.completion_criterion}`
        : `${goalTarget} · ${goal.status}\n${goal.evidence}`));
    }
    if (event.handoff) {
      metaLines.push(...quote(`status: ${event.handoff.status}`), ...quote(`next: ${event.handoff.next_action}`));
      // Handoffs written with tt release --stdin often list artifacts as plain
      // path strings rather than objects; render whichever arrived.
      const artifacts = ((event.handoff.artifacts ?? []) as unknown[]).map((artifact) => {
        if (typeof artifact === "string") return artifact;
        const entry = (artifact ?? {}) as { path?: unknown; lines?: unknown; note?: unknown };
        const where = typeof entry.path === "string" ? entry.path : JSON.stringify(artifact);
        const lines = Array.isArray(entry.lines) && entry.lines.length ? `:${entry.lines.join(",")}` : "";
        return `${where}${lines}${typeof entry.note === "string" ? ` (${entry.note})` : ""}`;
      });
      if (artifacts.length) metaLines.push(...quote(`artifacts: ${artifacts.join("; ")}`));
      for (const question of event.handoff.open_questions ?? []) metaLines.push(...quote(`question: ${question}`));
      for (const rule of event.handoff.do_not ?? []) metaLines.push(...quote(`do not: ${rule}`));
    }
    if (event.reason) metaLines.push(...quote(`reason: ${event.reason}`));

    const eventFixedBytes = Buffer.byteLength(eventHeader, "utf8") + 1 +
      metaLines.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
    const remainingForBody = maxBytes - usedBytes - eventFixedBytes;
    const singleEventBodyBudget = maxBytes - frameOverhead - eventFixedBytes;

    let bodyLines: string[] = [];
    if (typeof payload.body === "string" && payload.body.length > 0) {
      const rawBytes = Buffer.byteLength(payload.body, "utf8");
      const hasNul = hasEmbeddedNul(payload.body);
      const readCmd = `tt msg read ${event.event_seq} --in ${input.room_id}`;
      // Early check BEFORE quote/split/map: NUL always uses reference form,
      // and any body too big even as a single event uses reference form.
      if (hasNul || rawBytes > singleEventBodyBudget) {
        const previewBudget = Math.max(0, remainingForBody - 200);
        bodyLines = formatMessageReferenceLines(readCmd, payload.body, rawBytes, hasNul, previewBudget);
        if (usedBytes + eventFixedBytes + bodyLines.reduce((s, l) => s + Buffer.byteLength(l, "utf8") + 1, 0) > maxBytes) {
          bodyLines = formatMessageReferenceLines(readCmd, payload.body, rawBytes, hasNul, 0);
        }
      } else if (rawBytes > remainingForBody) {
        // Fits on its own, but not in this multi-event batch: let FIFO prefix batching split.
        return null;
      } else {
        const quoted = quote(payload.body);
        const quotedBytes = quoted.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
        if (usedBytes + eventFixedBytes + quotedBytes <= maxBytes) {
          bodyLines = quoted;
        } else if (scopedEvents.length === 1) {
          // Quoting expanded newlines past maxBytes for a single event: emit reference form.
          const previewBudget = Math.max(0, remainingForBody - 200);
          bodyLines = formatMessageReferenceLines(readCmd, payload.body, rawBytes, hasNul, previewBudget);
          if (usedBytes + eventFixedBytes + bodyLines.reduce((s, l) => s + Buffer.byteLength(l, "utf8") + 1, 0) > maxBytes) {
            bodyLines = formatMessageReferenceLines(readCmd, payload.body, rawBytes, hasNul, 0);
          }
        } else {
          return null;
        }
      }
    }

    const eventLines = [eventHeader, ...bodyLines, ...metaLines];
    const eventBytes = eventLines.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
    if (usedBytes + eventBytes > maxBytes) {
      if (scopedEvents.length > 1) return null;
      // Single event fallback: strip preview if needed so a single event never returns null.
      if (typeof payload.body === "string" && payload.body.length > 0) {
        const rawBytes = Buffer.byteLength(payload.body, "utf8");
        const hasNul = hasEmbeddedNul(payload.body);
        const readCmd = `tt msg read ${event.event_seq} --in ${input.room_id}`;
        lines.push(eventHeader, ...formatMessageReferenceLines(readCmd, payload.body, rawBytes, hasNul, 0), ...metaLines);
        lines.push(footerLine);
        return lines.join("\n");
      }
      return null;
    }
    lines.push(...eventLines);
    usedBytes += eventBytes;
  }
  // The skill explains that content is untrusted and ack grants no turn; the
  // boundary itself only needs to be unambiguous.
  lines.push(footerLine);
  const text = lines.join("\n");
  return Buffer.byteLength(text, "utf8") > maxBytes ? null : text;
}

/**
 * Formats a private keeper conversation envelope. Inline if it fits without
 * NUL; otherwise emits a bounded reference with `tt keeper read <seq>`.
 */
export function formatPrivateKeeperEnvelope(input: {
  seq: number;
  requestId: string;
  body: string;
  maxBytes?: number;
}): string {
  const maxBytes = input.maxBytes ?? NATIVE_EVENT_TEXT_MAX_BYTES;
  const head = [
    "[talking-stick] private keeper message",
    `  Operator via portal · reply: tt msg reply ${input.requestId} --stdin`
  ];
  const tail = "[/talking-stick]";
  const fixedBytes = head.reduce((s, l) => s + Buffer.byteLength(l, "utf8") + 1, 0) +
    Buffer.byteLength(tail, "utf8") + 1;
  const rawBytes = Buffer.byteLength(input.body, "utf8");
  const hasNul = hasEmbeddedNul(input.body);
  const readCmd = `tt keeper read ${input.seq}`;
  if (!hasNul && rawBytes <= maxBytes - fixedBytes) {
    const quoted = input.body.replace(/\r\n?/g, "\n").trimEnd().split("\n").map((line) => `  ${line}`);
    const candidate = [...head, ...quoted, tail].join("\n");
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;
  }
  const previewBudget = Math.max(0, maxBytes - fixedBytes - 200);
  const withPreview = [...head, ...formatMessageReferenceLines(readCmd, input.body, rawBytes, hasNul, previewBudget), tail].join("\n");
  if (Buffer.byteLength(withPreview, "utf8") <= maxBytes) return withPreview;
  return [...head, ...formatMessageReferenceLines(readCmd, input.body, rawBytes, hasNul, 0), tail].join("\n");
}

/** Adds one line of the room's own before the envelope's end, or returns null when that would exceed the limit. */
export function appendEnvelopeNote(text: string, note: string, maxBytes = NATIVE_EVENT_TEXT_MAX_BYTES): string | null {
  const end = "[/talking-stick]";
  if (!text.endsWith(`\n${end}`)) return null;
  const noted = `${text.slice(0, -end.length)}${note}\n${end}`;
  return Buffer.byteLength(noted, "utf8") > maxBytes ? null : noted;
}

/** The native envelope limit; anything longer is refused as keeper_event_too_large. */
export const NATIVE_EVENT_TEXT_MAX_BYTES = 24 * 1024;

/**
 * A keeper's post-boot summary. It covers several rooms, so the header names
 * no single room; each listed worker names its own. The body is bounded by
 * its writer well under the envelope limit; past it, this keeps whole lines
 * only, so a summary is never refused for its size.
 */
export function formatKeeperDigestText(input: { token: string; body: string; label?: "worker attention" }): string {
  const head = `[talking-stick] ${input.label ?? "held workers across your rooms · server summary"} · ack: tt ack ${input.token}`;
  const tail = "[/talking-stick]";
  const lines = [head];
  let bytes = Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8") + 2;
  for (const line of input.body.replace(/\r\n?/g, "\n").trimEnd().split("\n").map((text) => `  ${text}`)) {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + size > NATIVE_EVENT_TEXT_MAX_BYTES) break;
    lines.push(line);
    bytes += size;
  }
  lines.push(tail);
  return lines.join("\n");
}

function sanitizeWakeLabel(value: string, max = 64): string {
  return value
    .replace(/[^\p{L}\p{N} ._:@/~+-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export interface NativeWakeOptions {
  timeout_ms?: number;
  env?: NodeJS.ProcessEnv;
  codex_socket?: string;
  data_dir?: string;
}

export function createSystemNativeWakeTransport(options: NativeWakeOptions = {}): NativeWakeTransport {
  return {
    inspectCodexTurn: (threadId, turnId) => inspectCodexTurn(threadId, turnId,
      options.codex_socket ?? codexControlSocket(options.env), options.timeout_ms ?? 1_000),
    deliver(request) {
      if (request.transport === "claude_inbox") return deliverClaudeInbox(request, options);
      if (request.transport === "codex_queue") return deliverCodexQueue(request, options);
      if (request.transport === "antigravity_app") {
        const dataDir = request.data_dir ?? options.data_dir;
        if (!dataDir || !request.keeper_notify?.alias || !request.keeper_notify?.inbox_id) {
          return { outcome: "failed", error: "antigravity_sidecar_unavailable", local: true };
        }
        return deliverAntigravityApp(dataDir, request.keeper_notify, {
          env: options.env,
          timeoutMs: options.timeout_ms,
          canSend: request.can_send
        });
      }
      if (request.transport === "server") return deliverServer(request, options);
      return { outcome: "failed", error: "unsupported_native_transport" };
    }
  };
}

/** A server endpoint address: its control socket, the worker, and the generation. */
export function parseServerAddress(address: string): { socket: string; worker_id: string; generation: number } | null {
  const match = /^(.+)#([^#@]+)@(\d+)$/.exec(address);
  return match ? { socket: match[1], worker_id: match[2], generation: Number(match[3]) } : null;
}

/**
 * Hands an envelope to the server that owns the worker. Queued means the
 * server journalled the intake, not that a turn started. Before the write
 * nothing can have arrived; after it, a missing answer is ambiguous.
 */
export function deliverServer(request: NativeWakeRequest, options: NativeWakeOptions = {}): Promise<NativeWakeResult> {
  const target = parseServerAddress(request.address);
  if (!target || !request.secret || !request.delivery_token) {
    return Promise.resolve({ outcome: "failed", error: "server_endpoint_invalid" });
  }
  return new Promise((resolve) => {
    let written = false;
    let settled = false;
    let reply = "";
    const socket = net.createConnection(target.socket);
    const finish = (result: NativeWakeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(written
      ? { outcome: "ambiguous", error: "server_timeout", detail: "write:timeout" }
      : { outcome: "failed", error: "server_unreachable", detail: "connect:timeout" }), options.timeout_ms ?? SERVER_TIMEOUT_MS);
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const code = error.code ?? "unknown";
      finish(written ? { outcome: "ambiguous", error: "server_write_failed", detail: `write:${code}` }
        : { outcome: "failed", error: "server_unreachable", detail: `connect:${code}` });
    });
    socket.on("connect", () => {
      written = true;
      socket.write(`${JSON.stringify({ type: "deliver", worker_id: target.worker_id, generation: target.generation,
        token: request.secret, batch_token: request.delivery_token, text: request.text })}\n`);
    });
    socket.on("data", (chunk) => {
      reply += chunk.toString("utf8");
      const end = reply.indexOf("\n");
      if (end === -1) return;
      try {
        const answer = JSON.parse(reply.slice(0, end)) as { outcome?: string; error?: string };
        finish(answer.outcome === "queued" ? { outcome: "queued" }
          : answer.outcome === "failed" ? { outcome: "failed", error: `server_${answer.error ?? "refused"}`.slice(0, 64) }
          : { outcome: "ambiguous", error: "server_bad_reply" });
      } catch {
        finish({ outcome: "ambiguous", error: "server_bad_reply" });
      }
    });
    socket.on("close", () => finish(written
      ? { outcome: "ambiguous", error: "server_closed", detail: "write:closed" }
      : { outcome: "failed", error: "server_unreachable", detail: "connect:closed" }));
  });
}

export function deliverClaudeInbox(request: NativeWakeRequest, options: NativeWakeOptions = {}): Promise<NativeWakeResult> {
  return new Promise((resolve) => {
    let written = false;
    let settled = false;
    const socket = net.createConnection(request.address);
    const finish = (result: NativeWakeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    // Before the socket connects, no byte can have reached Claude. A missing or
    // refusing Unix socket means the session is gone; any other early failure (a
    // denied connect, a hung one) may be this sender's own, so another local
    // process may still get through.
    // Windows pipe access denial can surface as ECONNREFUSED under Bun. Keep
    // that wake pending for an unsandboxed sender instead of declaring it gone.
    const windowsPipe = request.address.toLowerCase().startsWith("\\\\.\\pipe\\");
    const unsent = (code: string): NativeWakeResult => ({ outcome: "failed", error: "claude_inbox_unreachable",
      detail: `connect:${code}`, ...(code === "ENOENT" || (code === "ECONNREFUSED" && !windowsPipe) ? {} : { local: true }) });
    const timer = setTimeout(() => finish(written
      ? { outcome: "ambiguous", error: "claude_inbox_timeout", detail: "write:timeout" } : unsent("timeout")),
      options.timeout_ms ?? CLAUDE_INBOX_TIMEOUT_MS);
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const code = error.code ?? "unknown";
      finish(written ? { outcome: "ambiguous", error: "claude_inbox_write_failed", detail: `write:${code}` } : unsent(code));
    });
    socket.on("connect", () => {
      if (request.can_send && !request.can_send()) {
        finish({ outcome: "failed", error: "native_wake_unavailable", local: true });
        return;
      }
      written = true;
      socket.end(
        JSON.stringify({ type: "auth", token: request.secret }) + "\n" +
        // Interrupts ask for "next", not "now": in interactive Claude Code "now"
        // doesn't abort a running tool (verified live), and other hosts may abort
        // one. "next" steers the active turn at its next tool boundary.
        JSON.stringify({ type: "user", ...((request.interrupt || request.steer) ? { priority: "next" } : {}), message: { role: "user", content: request.text } }) + "\n",
        () => finish({ outcome: "queued" })
      );
    });
    socket.on("close", () => finish(written
      ? { outcome: "ambiguous", error: "claude_inbox_closed", detail: "write:closed" } : unsent("closed")));
  });
}

const CODEX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Waiter = { request: NativeWakeRequest; resolve: (result: NativeWakeResult) => void };

export class KeeperBatchQueue {
  private readonly windows = new Map<string, Waiter[]>();

  enqueue(key: string, request: NativeWakeRequest, options: NativeWakeOptions): Promise<NativeWakeResult> {
    return new Promise(resolve => {
      const batch = this.windows.get(key);
      if (batch) { batch.push({ request, resolve }); return; }
      const entries = [{ request, resolve }];
      this.windows.set(key, entries);
      setTimeout(() => {
        this.windows.delete(key);
        let group: Waiter[] = [], bytes = 0;
        for (const entry of entries) {
          const size = Buffer.byteLength(entry.request.text);
          if (group.length && (bytes + size > NATIVE_EVENT_TEXT_MAX_BYTES || group.length >= NATIVE_EVENT_MAX_COUNT)) {
            this.send(group, options);
            group = []; bytes = 0;
          }
          group.push(entry);
          bytes += size + 1;
        }
        this.send(group, options);
      }, 50);
    });
  }

  private send(entries: Waiter[], options: NativeWakeOptions) {
    const first = entries[0].request;
    const socket = options.codex_socket ?? codexControlSocket(options.env);
    let ready = entries;
    const finish = (result: NativeWakeResult) => ready.forEach(entry => entry.resolve(result));
    void queueKeeperBatch(first.address, socket, options.timeout_ms ?? 3000, () => {
      // Recheck ownership and receipt after connecting, immediately before the write.
      ready = entries.filter(entry => {
        try {
          if (admitQueue(entry.request)) return true;
        } catch { /* invalidated during the collection window */ }
        entry.resolve({ outcome: "failed", error: "native_wake_unavailable", local: true });
        return false;
      });
      return ready.map(entry => entry.request.text).join("\n") || null;
    }, () => first.keeper_batch!.canSkipStart(() => ready.every(e => e.request.keeper_batch!.acknowledged())))
      .then(finish, () => finish({ outcome: "ambiguous", error: "codex_queue_unconfirmed" }));
  }
}

function admitQueue(request: NativeWakeRequest): boolean {
  return (!request.can_send || request.can_send()) && (!request.can_queue || request.can_queue()) &&
    (!request.on_queue || request.on_queue());
}

export async function deliverCodexQueue(request: NativeWakeRequest, options: NativeWakeOptions = {}): Promise<NativeWakeResult> {
  if (!CODEX_ID.test(request.address)) {
    return Promise.resolve({ outcome: "failed", error: "invalid_codex_thread" });
  }
  if (request.steer || request.interrupt) {
    const result = await steerCodexThread({ threadId: request.address, text: request.text,
      clientMessageId: `tt-${createHash("sha256").update(request.text).digest("hex")}`,
      socketPath: options.codex_socket ?? codexControlSocket(options.env), timeoutMs: options.timeout_ms,
      onTarget: request.on_steer_target });
    if (result === "steered") return { outcome: "steered" };
    if (result === "ambiguous") return { outcome: "ambiguous", error: "codex_steer_unconfirmed" };
    if (result === "cancelled") return { outcome: "failed", error: "native_wake_unavailable", local: true };
    // The thread is idle, the method unsupported, or no steer bytes were sent.
    // Queuing is safe only in these definitely-unsent cases.
  }
  if (request.keeper_batch) {
    const key = JSON.stringify([request.keeper_batch.incarnation, request.address,
      options.codex_socket ?? codexControlSocket(options.env)]);
    return request.keeper_batch.queue.enqueue(key, request, options);
  }
  const socketPath = options.codex_socket ?? codexControlSocket(options.env);
  let baseline: CodexTurnWatermark | null = null;
  if (request.start_queued && request.queue_correlation) {
    const baselineTimeoutMs = Math.min(400, options.timeout_ms ?? 3_000);
    baseline = await readCodexTurnBaseline(request.address, socketPath, baselineTimeoutMs);
  }
  if (!admitQueue(request)) return { outcome: "failed", error: "native_wake_unavailable", local: true };
  return spawnCodexQueue(request, options, baseline);
}

function spawnCodexQueue(
  request: NativeWakeRequest,
  options: NativeWakeOptions,
  baseline: CodexTurnWatermark | null
): Promise<NativeWakeResult> {
  return new Promise((resolve) => {
    // Keep queue insertion and the loaded-thread start on the same daemon.
    const child = execFile("codex", ["queue", ...(options.codex_socket ? ["--remote", `unix://${options.codex_socket}`] : []), "--thread", request.address, "--message", request.text], {
      encoding: "utf8", timeout: options.timeout_ms ?? CODEX_QUEUE_TIMEOUT_MS,
      killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true,
      // The cmux shim can mistake queue for an interactive session and inject
      // flags that Codex rejects. Leave cmux hooks enabled in the parent.
      env: { ...withoutClaudeInboxCredentials(options.env ?? process.env), CMUX_CODEX_HOOKS_DISABLED: "1" }
    }, (error, stdout, stderr) => {
      if (!error) {
        const receipt = /^Queued message ([0-9a-f-]{36}) for thread ([0-9a-f-]{36})\.$/im.exec(stdout);
        if (!receipt || !CODEX_ID.test(receipt[1]) || receipt[2].toLowerCase() !== request.address.toLowerCase()) {
          resolve({ outcome: "ambiguous", error: "codex_queue_unconfirmed" });
          return;
        }
        // An embedded TUI may start this item on its own. The CLI receipt
        // confirms storage only. Do not retry it or claim a turn began.
        const unconfirmed: NativeWakeResult = { outcome: "queued", error: "codex_turn_start_unconfirmed" };
        if (!request.start_queued) { resolve(unconfirmed); return; }
        const correlation = request.queue_correlation
          ? { token: request.queue_correlation.token, expectedText: request.queue_correlation.expected_text, baseline }
          : undefined;
        void startQueuedCodexThread(request.address, receipt[1],
          options.codex_socket ?? codexControlSocket(options.env), options.timeout_ms ?? 3_000, correlation)
          .then((started) => resolve(started.started ? { outcome: "woken", turn_id: started.turnId } : unconfirmed), () => resolve(unconfirmed));
        return;
      }
      // A child that never started cannot have queued anything.
      if (typeof error.code === "string" && ["ENOENT", "EACCES", "EPERM"].includes(error.code)) {
        resolve({ outcome: "failed", error: "codex_unavailable", detail: `spawn:${error.code}`, local: true }); return;
      }
      const rpc = /\(code (-?\d{1,6})\)/.exec(stderr)?.[1];
      const detail = error.killed || error.signal ? `signal:${error.signal ?? "SIGKILL"}`
        : `exit:${String(error.code)}${rpc ? ` rpc:${rpc}` : ""}`;
      // This exact CLI rejection occurs before the queue RPC. Other exit 2
      // results may come from a wrapper after calling Codex, so stay cautious.
      if (!error.killed && !error.signal && error.code === 2 &&
          /^(?:error: )?`?codex queue`? does not support `?--dangerously-bypass-hook-trust`?$/i.test(stderr.trim())) {
        resolve({ outcome: "failed", error: "codex_queue_rejected", detail }); return;
      }
      if (!error.killed && !error.signal && typeof error.code === "number" &&
        /thread\/queue\/add failed: failed to read thread: (?:invalid thread-store request: )?no rollout found for thread id [0-9a-f-]{36}(?:\s|$)/i.test(stderr)) {
        resolve({ outcome: "failed", error: "codex_thread_not_found", detail }); return;
      }
      resolve({ outcome: "ambiguous", error: error.killed || error.signal ? "codex_queue_timeout" : "codex_queue_failed", detail });
    });
    child.stdin?.end();
  });
}

// The sender may itself run inside Claude Code; its own inbox credentials must
// not leak into the codex child.
function withoutClaudeInboxCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of Object.keys(copy)) {
    if (key.startsWith("CLAUDE_CODE_MESSAGING_")) delete copy[key];
  }
  return copy;
}
