import type { CodexKeeperOwner } from "../keeper-link.js";
import { outstandingWork, type WorkerQueue } from "../managed-work.js";
import os from "node:os";
import type { HeldDelivery } from "../held-delivery.js";
import type { TalkingStickService, UnconfirmedServerBatch } from "../service.js";
import type { EvaluateIdleRoomInput, EvaluateIdleRoomResult, IdleCheckFlushOutcome } from "../room-idle.js";
import type { KeeperOverdueBlockerSweepResult, ProcessMetadata } from "../types.js";
import { readCliSessions, resolveCliSessionPath } from "../session-store.js";
import { withImmediateTransaction } from "../db.js";
import { findWorkerGcTarget, listReleasedManagedGuards, sharingGenerations, type ManagedGuard, type WorkerGcTarget } from "./membership-gc.js";
import type { DesiredState, GenerationRow, HoldReason, SteerMode, SteerOutcome } from "./state.js";
import { holdRemedy, removeRemedy, staleLabel, staleReason, type StaleReason } from "./hold-remedy.js";
import { sanitizeRpcFailure, type Harness, type InterruptOutcome, type SanitizedRpcFailure } from "./adapter.js";
import { displayText } from "./approval-detail.js";
import { sessionsWithUnread } from "./start-order.js";
import { durationLabel, type WorkerAttentionNotice } from "./worker-attention.js";

// What the server asks of the room. It never writes presence or model
// activity; the only membership it touches is an authorized recovery join for
// a worker it owns.

export interface RoomBridge {
  acceptWorkerView?: TalkingStickService["acceptWorkerView"];
  outstandingWork?(queue: WorkerQueue): ReturnType<typeof outstandingWork>;
  noticeAttention?(input: WorkerAttentionNotice): boolean | void;
  /** Native sessions with unread room messages, which start ahead of quiet ones. */
  sessionsWithUnread?(): ReadonlySet<string>;
  /** Verifies that a worker's room is open, non-moving, non-closing, and not shared/foreign for this live process. */
  workerAttentionRoomSafe?(input: {
    cwd: string;
    harness: string;
    session_id: string | null;
    pid: number;
    process_started_at: string;
  }): { room_id: string } | null;
  /** Room scope for new turn content. Null means operator-only. */
  workerTurnRoom?(input: { cwd: string; harness: Harness; session_id: string | null; pid: number; process_started_at: string }): string | null;
  /** fenceManagedDelivery for one batch, proven by this generation's endpoint and token. */
  fence(input: { endpoint_address: string; delivery_secret: string; batch_token: string;
    rebuild?: boolean | "shown"; transition: "writing" | "written" | "unsent" }): void | { text?: string; status?: string };
  /** Which of these deliveries their worker acknowledged, and when. */
  acknowledgedBatches?(tokens: readonly string[]): Array<{ token: string; acknowledged_at: string }>;
  /** Whether one of these queued batches is still unread and due to be shown by the worker's own hook. */
  hasBatchToShow?(tokens: readonly string[]): boolean;
  /** Batches whose sender timed out waiting for this server's answer. */
  unconfirmedBatches?(socketPath: string): UnconfirmedServerBatch[];
  /** Settles one of them as queued, on the server's own journal; it sends nothing. */
  confirmBatch?(batch: UnconfirmedServerBatch): boolean;
  /** Flushes eligible pending server wakes for one exact verified generation endpoint. */
  flushServerEndpointWake?(input: { endpoint_address: string; delivery_secret: string }): Promise<number>;
  /** This endpoint's written delivery that is still unacknowledged while unread work waits behind it. */
  heldDelivery?(endpointAddress: string): HeldDelivery | null;
  /** Claims the single reminder for that held delivery; false when it was already reminded or is no longer held. */
  claimHeldDeliveryReminder?(endpointAddress: string, token: string): boolean;
  /**
   * Recovers the lost memberships of one owned worker's exact process with its
   * own recovery credential, and registers its server endpoint. Returns
   * what it recovered and why anything was refused.
   */
  recover(input: { harness: Harness; session_id: string; pid: number; process_started_at: string;
    endpoint_address: string; delivery_secret: string }): { recovered: string[]; refused: Array<{ agent_id: string; error: string }> };
  /**
   * Records that this exact process started the session, as its server
   * observed through the harness protocol. A headless worker loads no user
   * hooks, so this is the evidence a resumed process needs to recover.
   */
  sessionStarted(input: { harness: Harness; session_id: string; pid: number; process_started_at: string }): void;
  lostSessions(input: { harness: Harness; session_id: string }): Array<{ room_id: string; agent_id: string }>;
  /**
   * Inspect this generation and every listed peer under one room write lock,
   * then commit the stop before that lock is released.
   */
  withGcTarget?(socket: string, generation: GenerationRow, peers: GenerationRow[], now: Date,
    desiredVersion: (row: GenerationRow) => number | undefined, stop: (target: WorkerGcTarget) => boolean): boolean;
  /** An operator stop marks this generation's memberships departed without a room leave. */
  recordStoppedDeparture?(address: string, tokenHash: string, at: string, desiredVersion: number): void;
  /** Drops that marker once the same generation is resumed at a newer desired version. */
  retractOperatorDeparture?(address: string, tokenHash: string, desiredVersion: number): void;
  forgetGeneration?(address: string, tokenHash: string): void;
  releasedGuards?(socket: string): ManagedGuard[];
  forgetGuard?(guard: ManagedGuard): void;
  isEnrolled(input: { harness: Harness; session_id: string | null; pid: number; process_started_at: string;
    endpoint_address: string }): boolean;
  codexKeeper?: {
    attach(owner: CodexKeeperOwner): void;
    claim(owner: CodexKeeperOwner): { request_id: string; body: string; canSend(): boolean; check(reply?: string): boolean } | null;
  };
  /** Whether a keeper the server runs has registered its inbox from this native session. */
  keeperRegistered?(input: { alias: string; session_id: string; pid: number; process_started_at: string }): boolean;
  /** Durable ownership check for a keeper alias (independent of process liveness). */
  keeperAliasOwner?(input: {
    alias: string;
    expected_transport?: "claude_inbox" | "server_codex";
    processes: ReadonlyArray<{ session_id: string; pid: number; process_started_at: string }>;
  }): "mine" | "absent" | "other" | "unavailable";
  /** The name on the inbox one of these processes registered: the keeper's name, whatever the server's record says. */
  serverKeeperAlias?(processes: ReadonlyArray<{ session_id: string; pid: number; process_started_at: string }>): string | null;
  /** Removes the inbox a stopped server-run keeper registered, unless the alias has moved to another session. */
  unregisterKeeper?(input: { alias: string; processes: ReadonlyArray<{ session_id: string; pid: number; process_started_at: string }> }): boolean;
  /**
   * Holds the room write lock from the enrollment read through `stop`.
   * A join commits before that read, or after the timeout, never between them.
   */
  withUnenrolled?(input: { harness: Harness; session_id: string | null; pid: number; process_started_at: string;
    endpoint_address: string }, stop: () => boolean): boolean;
  /**
   * Announces a held worker in its folder's room, and to that room's designated
   * keeper, once per (worker, generation, reason). True when this call announced it.
   */
  noticeHold?(input: HeldWorkerNotice): boolean;
  /**
   * Once per server startup (`bootId`): each designated keeper gets one summary
   * of every held worker in its rooms, including holds announced before the
   * restart, and each hold not yet announced is reserved.
   * Workers in a room without a keeper, or in no room, are left to noticeHold.
   * Returns how many workers the digests covered.
   */
  noticeHoldDigest?(input: HeldWorkerDigestEntry[], bootId: string): number;
  /** Re-arms that startup's summaries that definitely never reached their keeper. */
  rearmHoldDigest?(bootId: string): number;
  /** Releases this startup's unsent summaries that can no longer be sent, so their new holds reach each room's current keeper. */
  invalidateHoldDigests?(): number;
  /** Records the server's new startup before any notice; earlier summaries become unsendable at once. */
  beginHoldDigestStartup?(bootId: string): number;
  /** Dispatches held-worker notices still waiting for their keeper. */
  flushHoldNotices?(): Promise<void>;
  recordWorkerApprovalDenied?(input: Parameters<TalkingStickService["recordWorkerApprovalDenied"]>[0]): void;
  /** Records one room event for a headless worker interrupt action. */
  recordWorkerInterrupt?(input: WorkerInterruptNotice): { room_id: string; event_seq: number } | null;
  /** Lists open non-archived rooms that have at least one open goal for G53 idle monitoring. */
  listIdleWatchRooms?(): Array<{ room_id: string; canonical_path: string }>;
  /** Resolves the open room_id owning a worker's working directory (read-only). */
  workerRoomId?(cwd: string): string | null;
  /** Lists rooms and agent IDs currently bound to one live server delivery endpoint address. */
  endpointMembers?(endpointAddress: string): Array<{ room_id: string; agent_id: string }>;
  /** Atomically evaluates one room for G53 continuous room-wide inactivity. */
  evaluateIdleRoom?(input: EvaluateIdleRoomInput): EvaluateIdleRoomResult;
  /** Escalates once per episode ONLY when a committed idle-check wake definitely failed delivery. */
  recordFailedIdleWake?(input: { room_id: string; episode_key: string; event_seq: number; lead_agent_id: string | null; now?: Date }): { event_seq: number; keeper_notified: boolean } | null;
  /** Flushes one committed idle-check wake with event-specific outcome reporting. */
  flushIdleCheckWake?(input: { room_id: string; agent_id: string; event_seq: number; endpoint?: { endpoint_address: string; delivery_secret: string } | null }): Promise<IdleCheckFlushOutcome>;
  /** Dedicated server-side sweep for overdue tracked blockers and expired explicit waits. */
  checkOverdueKeeperBlockers?(input?: { now?: Date; check_interval_ms?: number }): Promise<KeeperOverdueBlockerSweepResult>;
  recordWorkerSteer?(input: {
    cwd: string; room_id: string | null; actor: string; keeper_alias: string | null; worker_id: string;
    outcome: SteerOutcome; how: SteerMode | null; text: string | null; request_id: string;
  }): { room_id: string; event_seq: number } | null;
  /** Revalidates a queued control request's keeper incarnation, room designation, and live native-room scope at dispatch. */
  verifyWorkerOperator?(input: {
    cwd: string;
    agent_id: string;
    is_operator?: boolean;
    process_metadata?: ProcessMetadata;
    expected_room_id?: string | null;
    expected_keeper_alias?: string | null;
    live_generation?: { harness: Harness; session_id: string | null; pid: number; process_started_at: string } | null;
  }): { room_id: string | null; keeper_alias: string | null };
}

export interface WorkerInterruptNotice {
  worker_id: string;
  cwd: string;
  room_id?: string | null;
  generation: number | null;
  actor: string;
  keeper_alias: string | null;
  outcome: InterruptOutcome;
  restarted: boolean;
  reason: string | null;
}

export function workerInterruptNoticeText(input: WorkerInterruptNotice): string {
  const who = input.keeper_alias ? `keeper ${input.keeper_alias}` : input.actor;
  const action = input.outcome === "interrupted"
    ? `interrupted ${input.worker_id}`
    : input.restarted
      ? `restarted ${input.worker_id} after ${input.outcome} interrupt`
      : `interrupt for ${input.worker_id} was ${input.outcome}`;
  const reason = input.reason?.trim() ? `: ${displayText(input.reason.trim(), 200)}` : "";
  return `${who} ${action}${reason}`;
}

export interface HeldWorkerDigestEntry extends HeldWorkerNotice {
  /** The folder is gone; the hold above is kept. */
  folder_missing: boolean;
  /** Server startups it has stayed held across. */
  hold_boot_count: number;
  desired: DesiredState;
}

export interface HeldWorkerNotice {
  worker_id: string;
  harness?: string;
  /** The latest generation, or 0 when the worker never started one. */
  generation: number;
  hold_reason: HoldReason;
  cwd: string;
  /** Sanitized (method, code, phase) when a protocol rejection or timeout caused the hold. */
  rpc?: SanitizedRpcFailure;
}

function isPinUnavailableHold(input: { hold_reason: HoldReason; rpc?: SanitizedRpcFailure }): boolean {
  return input.hold_reason === "protocol_error" && sanitizeRpcFailure(input.rpc)?.pin_unavailable === true;
}

function pinUnavailableRemedy(workerId: string): string {
  return `check tt server status for the configured model; restore its availability before tt server resume ${workerId}; ` +
    `if permanently unavailable, leave ${workerId} held and start a separate worker`;
}

/** One line naming the worker, its folder, the hold and the command that clears it. */
export function heldWorkerNoticeText(input: HeldWorkerNotice): string {
  const when = input.generation > 0 ? `generation ${input.generation}` : "never started";
  if (isPinUnavailableHold(input)) {
    return `Server worker ${input.worker_id} is held (configured model unavailable, ${when}) in ${input.cwd}. ` +
      `Next: ${pinUnavailableRemedy(input.worker_id)}.`;
  }
  const rpc = sanitizeRpcFailure(input.rpc);
  const rpcParts = rpc
    ? [rpc.method, rpc.code !== undefined ? `code ${rpc.code}` : null].filter(Boolean).join(", ")
    : "";
  const reasonLabel = rpcParts ? `${input.hold_reason} (${rpcParts})` : input.hold_reason;
  const remedy = holdRemedy(input.worker_id, input.hold_reason, input.harness);
  const contextNote = input.hold_reason === "resume_failed" && rpcParts
    ? ". Starting fresh drops the saved conversation context."
    : "";
  return `Server worker ${input.worker_id} is held (${reasonLabel}, ${when}) in ${input.cwd}. ` +
    `Next: ${remedy}${contextNote}`;
}

/** The operator's choices for one held worker, each a command or step, removal last when applicable. */
export function heldWorkerChoices(entry: Pick<HeldWorkerDigestEntry, "worker_id" | "hold_reason" | "folder_missing" | "desired" | "harness" | "rpc">): string[] {
  if (isPinUnavailableHold(entry)) {
    const next = pinUnavailableRemedy(entry.worker_id);
    return [entry.folder_missing ? `restore the folder, then ${next}` : next];
  }
  const choices: string[] = [];
  const next = entry.hold_reason === "folder_missing" ? `tt server resume ${entry.worker_id}` : holdRemedy(entry.worker_id, entry.hold_reason, entry.harness);
  choices.push(entry.folder_missing ? `restore the folder, then ${next}` : next);
  choices.push(`or remove it: ${removeRemedy(entry.worker_id, entry.desired)}`);
  return choices;
}

/** A summary's body stays under this many UTF-8 bytes, well inside the 24 KiB native envelope. */
export const HELD_WORKER_DIGEST_MAX_BYTES = 16 * 1024;

/** Most actionable first: a missing folder, then any other stale worker, then plain holds; then by room and worker. */
function digestRank(entry: HeldWorkerDigestEntry & { room_open: boolean }): number {
  const stale = staleReason(entry, entry.room_open);
  return stale === "folder_missing" ? 0 : stale ? 1 : 2;
}

/**
 * The one summary a keeper gets after a server restart: every held worker in
 * its rooms, its room, its hold, whether its folder is gone or it looks stale,
 * and the operator's choices. Whole entries are listed up to `maxBytes`; the
 * rest are counted in a last line pointing at the full list. A keeper relays
 * these; it removes nothing itself.
 */
export function heldWorkerDigestText(entries: ReadonlyArray<HeldWorkerDigestEntry & { room_path: string; room_open: boolean }>,
  maxBytes = HELD_WORKER_DIGEST_MAX_BYTES): string {
  const count = entries.length;
  const ordered = [...entries].sort((a, b) => digestRank(a) - digestRank(b) ||
    a.room_path.localeCompare(b.room_path) || a.worker_id.localeCompare(b.worker_id));
  const lines = [`The server restarted with ${count} held worker${count === 1 ? "" : "s"} in your rooms. ` +
    "Each needs the operator; none starts until one of these is run."];
  const size = (text: string) => Buffer.byteLength(text, "utf8") + 1;
  const more = (left: number) => `... and ${left} more held worker${left === 1 ? "" : "s"}. Run tt server status for the full list.`;
  let used = size(lines[0]);
  for (const [index, entry] of ordered.entries()) {
    const stale: StaleReason | null = staleReason(entry, entry.room_open);
    const state = [isPinUnavailableHold(entry) ? "held: configured model unavailable" : `held: ${entry.hold_reason}`, ...(entry.folder_missing ? ["folder missing"] : []),
      ...(stale && stale !== "folder_missing" ? [`stale: ${staleLabel(stale, entry.hold_boot_count)}`]
        : stale ? ["stale"] : [])].join(" · ");
    const block = [`- ${entry.worker_id} in ${entry.room_path} · ${state}`,
      ...heldWorkerChoices(entry).map((choice) => `    ${choice}`)];
    const blockBytes = block.reduce((total, line) => total + size(line), 0);
    const left = ordered.length - index - 1;
    // Room is kept for the closing count whenever anything might still follow.
    if (used + blockBytes + (left ? size(more(left)) : 0) > maxBytes) {
      lines.push(more(ordered.length - index));
      return lines.join("\n");
    }
    lines.push(...block);
    used += blockBytes;
  }
  return lines.join("\n");
}

export function createRoomBridge(service: TalkingStickService, options: { dataDir?: string; hostId?: string } = {}): RoomBridge {
  const hostId = options.hostId ?? os.hostname();
  return {
    workerTurnRoom: input => service.workerTurnRoom(input),
    outstandingWork: queue => outstandingWork(service.db, queue),
    sessionsWithUnread: () => sessionsWithUnread(service.db),
    acceptWorkerView: (read, ctx) => service.acceptWorkerView(read, ctx),
    fence: (input) => service.fenceManagedBatch(input),
    acknowledgedBatches: (tokens) => service.acknowledgedBatches(tokens),
    hasBatchToShow: (tokens) => service.hasServerBatchToShow(tokens),
    unconfirmedBatches: (socketPath) => service.unconfirmedServerBatches(socketPath),
    confirmBatch: (batch) => service.confirmServerBatch(batch),
    flushServerEndpointWake: (input) => service.flushServerEndpointWakes(input),
    listIdleWatchRooms: () => service.listIdleWatchRooms(),
    workerRoomId: (cwd) => service.workerRoomId(cwd),
    endpointMembers: (endpointAddress) => service.db.prepare<[string], { room_id: string; agent_id: string }>(
      "SELECT room_id, agent_id FROM member_wake_endpoints WHERE transport = 'server' AND address = ?"
    ).all(endpointAddress),
    evaluateIdleRoom: (input) => service.evaluateIdleRoom(input),
    recordFailedIdleWake: (input) => service.recordFailedIdleWake(input),
    flushIdleCheckWake: (input) => service.flushIdleCheckWake(input),
    heldDelivery: (endpointAddress) => service.heldDeliveries(endpointAddress)[0] ?? null,
    claimHeldDeliveryReminder: (endpointAddress, token) => service.claimHeldDeliveryReminder(endpointAddress, token),
    recover(input) {
      const harnessSessionId = `harness:${input.session_id}`;
      const recovered: string[] = [];
      const refused: Array<{ agent_id: string; error: string }> = [];
      const credentials = new Map(readCliSessions(resolveCliSessionPath(options.dataDir ? { dataDir: options.dataDir } : {}))
        .filter((session) => session.recovery_credential)
        .map((session) => [`${session.agent_id}\u0000${session.room_id}`, session.recovery_credential!]));
      const metadata = { host_id: hostId, pid: input.pid, process_started_at: input.process_started_at,
        session_kind: "harness_cli" as const, display_name: input.harness, harness_name: input.harness,
        harness_session_id: harnessSessionId, harness_host_id: hostId, harness_pid: input.pid,
        harness_process_started_at: input.process_started_at };
      const attempt = (agentId: string, act: () => void) => {
        try {
          act();
          recovered.push(agentId);
        } catch (error) {
          refused.push({ agent_id: agentId, error: (error as { code?: string }).code ?? String(error) });
        }
      };
      // A membership still bound to an earlier generation of this session, or
      // missing its endpoint, is re-bound atomically by the room.
      for (const member of service.findMembersForSession({ harness_name: input.harness, harness_session_id: harnessSessionId })) {
        if (member.harness_pid === input.pid && member.harness_process_started_at === input.process_started_at.trim()) {
          const endpoint = service.db.prepare("SELECT address FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ? AND transport = 'server'")
            .get(member.room_id, member.agent_id) as { address: string } | undefined;
          if (endpoint?.address === input.endpoint_address) continue;
        }
        const credential = credentials.get(`${member.agent_id}\u0000${member.room_id}`);
        attempt(member.agent_id, () => {
          if (!credential || member.harness_pid === null || member.harness_process_started_at === null) {
            throw Object.assign(new Error("credential_required"), { code: "credential_required" });
          }
          service.rebindSupervisedMember({ room_id: member.room_id, agent_id: member.agent_id, harness_session_id: harnessSessionId,
            credential, prior_pid: member.harness_pid, prior_process_started_at: member.harness_process_started_at,
            process_metadata: metadata, endpoint_address: input.endpoint_address, delivery_secret: input.delivery_secret });
        });
      }
      // The room checks the evidence: this exact process, or a new one with the
      // credential and its own session start.
      for (const lost of service.findLostMembersForSession({ harness_name: input.harness, harness_session_id: harnessSessionId })) {
        const credential = credentials.get(`${lost.agent_id}\u0000${lost.room_id}`);
        attempt(lost.agent_id, () => {
          service.joinPath({ agent_id: lost.agent_id, context_path: lost.canonical_path, room_id: lost.room_id, recover: true,
            ...(credential ? { recovery_credentials: { [lost.room_id]: credential } } : {}), process_metadata: metadata });
          service.registerNativeWakeEndpoint({ agent_id: lost.agent_id, room_id: lost.room_id, transport: "server",
            address: input.endpoint_address, secret: input.delivery_secret, harness_session_id: harnessSessionId, host_id: hostId });
        });
      }
      return { recovered, refused };
    },
    sessionStarted(input) {
      service.recordSessionLifecycle({ harness: input.harness, sessionId: input.session_id, pid: input.pid,
        processStartedAt: input.process_started_at, event: "SessionStart", hookSource: "server" });
    },
    lostSessions(input) {
      return service.findLostMembersForSession({ harness_name: input.harness, harness_session_id: `harness:${input.session_id}` });
    },
    withGcTarget(socket, generation, peers, now, desiredVersion, stop) {
      return withImmediateTransaction(service.db, () => {
        const target = findWorkerGcTarget(service.db, hostId, socket, generation, now, desiredVersion(generation));
        if (!target || sharingGenerations(peers, generation).some(peer =>
          !findWorkerGcTarget(service.db, hostId, socket, peer, now, desiredVersion(peer)))) return false;
        return stop(target);
      });
    },
    recordStoppedDeparture(address, tokenHash, at, desiredVersion) {
      service.db.prepare(`UPDATE managed_room_memberships SET departure = 'left', departed_at = ?, operator_version = ?
        WHERE host_id = ? AND address = ? AND token_hash = ? AND departure IS NULL`)
        .run(at, desiredVersion, hostId, address, tokenHash);
    },
    retractOperatorDeparture(address, tokenHash, desiredVersion) {
      service.db.prepare(`UPDATE managed_room_memberships SET departure = NULL, departed_at = NULL, operator_version = NULL
        WHERE host_id = ? AND address = ? AND token_hash = ? AND departure = 'left'
          AND operator_version IS NOT NULL AND operator_version != ?`)
        .run(hostId, address, tokenHash, desiredVersion);
    },
    forgetGeneration(address, tokenHash) {
      service.db.prepare("DELETE FROM managed_room_memberships WHERE host_id = ? AND address = ? AND token_hash = ?")
        .run(hostId, address, tokenHash);
    },
    releasedGuards(socket) { return listReleasedManagedGuards(service.db, hostId, socket); },
    forgetGuard(guard) {
      service.db.prepare("DELETE FROM managed_room_guards WHERE host_id = ? AND pid = ? AND process_started_at = ?")
        .run(hostId, guard.pid, guard.process_started_at);
    },
    isEnrolled(input) {
      const started = input.process_started_at.trim();
      if (!input.session_id) {
        // A launch that never reported a native session is still enrolled when this
        // generation's endpoint is bound to its exact process.
        return !!service.db.prepare(`SELECT 1 FROM member_wake_endpoints e
          JOIN room_members m ON m.room_id = e.room_id AND m.agent_id = e.agent_id
          WHERE e.transport = 'server' AND e.address = ? AND e.host_id = ?
            AND m.harness_host_id = ? AND m.harness_pid = ? AND trim(m.harness_process_started_at) = ?
          LIMIT 1`).get(input.endpoint_address, hostId, hostId, input.pid, started);
      }
      return service.findMembersForSession({ harness_name: input.harness, harness_session_id: `harness:${input.session_id}` })
        .some(member => member.harness_pid === input.pid &&
          member.harness_process_started_at?.trim() === started &&
          !!service.db.prepare(`SELECT 1 FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ?
            AND transport = 'server' AND address = ? AND host_id = ?`)
            .get(member.room_id, member.agent_id, input.endpoint_address, hostId));
    },
    codexKeeper: {
      attach: owner => service.attachCodexKeeper(owner),
      claim: owner => service.claimCodexQuestion(owner)
    },
    keeperRegistered(input) { return service.keeperRegisteredTo(input); },
    keeperAliasOwner(input) {
      try {
        return service.keeperAliasOwner(input);
      } catch {
        return "unavailable";
      }
    },
    unregisterKeeper(input) { return service.unregisterServerKeeper(input); },
    serverKeeperAlias(processes) { return service.serverKeeperAlias(processes); },
    withUnenrolled(input, stop) {
      return withImmediateTransaction(service.db, () => this.isEnrolled(input) ? false : stop());
    },
    workerAttentionRoomSafe(input) {
      return service.workerAttentionRoomSafe(input);
    },
    noticeAttention(input) {
      const duration = durationLabel(input.age_ms);
      let description: string;
      let remedy: string;
      if (input.kind === "long_tool") {
        description = `has been running a tool for ${duration}`;
        remedy = `If stuck, run tt server restart ${input.worker_id} (resumes the same session).`;
      } else if (input.kind === "model_silence") {
        const queuedSuffix = input.count ? ` with ${input.count} waiting` : "";
        if (input.auto_interrupt_outcome === "interrupted") {
          description = `had no model activity for ${duration}${queuedSuffix}; auto-interrupt confirmed (same session preserved)`;
          remedy = `Check tt server turn ${input.worker_id} to verify progress.`;
        } else if (input.auto_interrupt_outcome === "unconfirmed" || input.auto_interrupt_outcome === "unsupported") {
          description = `has had no model activity for ${duration}${queuedSuffix}; auto-interrupt was ${input.auto_interrupt_outcome}`;
          remedy = `Run tt server interrupt ${input.worker_id} --or-restart to cancel or, if unconfirmed or unsupported, restart on the same session.`;
        } else {
          description = `has had no model activity for ${duration}${queuedSuffix}`;
          remedy = `Check tt server turn ${input.worker_id}; run tt server interrupt ${input.worker_id} to cancel the turn (same session) or tt server interrupt ${input.worker_id} --or-restart to cancel or, if unconfirmed or unsupported, restart on the same session.`;
        }
      } else {
        description = `is busy with ${input.count} waiting · oldest ${duration}`;
        remedy = `Use tt server steer ${input.worker_id} "<message>" or tt server interrupt ${input.worker_id} if urgent, or tt server restart ${input.worker_id} if stuck (resumes the same session).`;
      }
      const body = `Worker ${input.worker_id} ${description}. ${remedy}`;
      const title = input.title && displayText(input.title, 160);
      const dedupe = { worker_id: input.worker_id, generation: input.generation,
        hold_reason: `attention:${input.kind}:${input.key}` };
      if (service.recordWorkerHold({ ...dedupe, cwd: input.cwd, body,
        keeper_attention: title ? `${body} Tool reported by the harness: ${title}` : body,
        attention_worker: input }) !== null) {
        return true;
      }
      return service.rearmWorkerHoldDelivery(dedupe);
    },
    noticeHold(input) {
      if (service.recordWorkerHold({ ...input, body: heldWorkerNoticeText(input) }) !== null) return true;
      // Already announced: while the worker is still held, retry a delivery that never left.
      service.rearmWorkerHoldDelivery(input);
      return false;
    },
    noticeHoldDigest(entries, bootId) {
      return service.recordWorkerHoldDigests(entries.map((entry) => ({ ...entry, body: heldWorkerNoticeText(entry) })), bootId,
        (group) => heldWorkerDigestText(group));
    },
    rearmHoldDigest(bootId) { return service.rearmHoldDigests(bootId); },
    invalidateHoldDigests() { return service.invalidateHoldDigests(); },
    beginHoldDigestStartup(bootId) { return service.beginHoldDigestStartup(bootId); },
    async flushHoldNotices() {
      for (const room of service.pendingWorkerHoldRooms()) await service.flushWakes(room);
    },
    checkOverdueKeeperBlockers(input) {
      return service.sweepOverdueKeeperBlockers(input);
    },
    recordWorkerApprovalDenied(input) { service.recordWorkerApprovalDenied(input); },
    recordWorkerInterrupt(input) {
      return service.recordWorkerInterrupt({
        cwd: input.cwd,
        room_id: input.room_id,
        actor: input.actor,
        keeper_alias: input.keeper_alias,
        body: workerInterruptNoticeText(input)
      });
    },
    recordWorkerSteer(input) {
      const who = input.keeper_alias ? `keeper ${input.keeper_alias}` : input.actor;
      const result = input.outcome === "accepted" ? input.how?.replaceAll("_", " ") ?? "accepted" : input.outcome.replaceAll("_", " ");
      const text = input.text?.trim() ? `: ${displayText(input.text.trim(), 200)}` : "";
      return service.recordWorkerInterrupt({
        ...input, event_type: "worker_steered", body: `${who} steer for ${input.worker_id} · ${result}${text}`
      });
    },
    verifyWorkerOperator(input) {
      return service.verifyWorkerOperator(input);
    }
  };
}
