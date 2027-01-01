import type { RoomDownPhase } from "./room-down.js";
import type { RoomHandoffPointer } from "./room-handoff.js";
import type { MessageAttachment } from "./attachments.js";
import type { NativeWakeState, NativeWakeTransportName } from "./native-wake.js";
export type AgentId = string;

export type StoredRoomState = "idle" | "owned" | "reserved" | "closed";

export type RoomState =
  | StoredRoomState
  | "stale_owner"
  | "owner_gone"
  | "owner_idle"
  | "recipient_gone"
  | "dormant";

export type SessionKind =
  | "human_guardian"
  | "human_cli"
  | "human_chat"
  | "harness_cli"
  | string;

export const HUMAN_CHAT_SESSION_KIND = "human_chat";

export type WaitIntent = "active" | "parked";
export type WaitMode = WaitIntent;
export type StandbyTransport = "cmux" | "manual";

export interface ProcessMetadata {
  host_id?: string | null;
  pid?: number | null;
  process_started_at?: string | null;
  session_kind?: SessionKind;
  display_name?: string | null;
  harness_name?: string | null;
  harness_session_id?: string | null;
  harness_host_id?: string | null;
  harness_pid?: number | null;
  harness_process_started_at?: string | null;
  /** Classified harness surface when applicable (e.g. desktop vs ide vs cli vs managed). */
  harness_surface?: string | null;
  /** True when Antigravity identity came from exact ANTIGRAVITY_CONVERSATION_ID (never TRAJECTORY_ID). */
  exact_conversation_id?: boolean;
}

export type HandoffArtifactRole =
  | "examine"
  | "review"
  | "edit"
  | "context"
  | "output";

export interface HandoffArtifact {
  path: string;
  lines?: number[];
  role: HandoffArtifactRole;
  note?: string;
}

export interface Handoff {
  status: string;
  next_action: string;
  artifacts?: HandoffArtifact[];
  open_questions?: string[];
  do_not?: string[];
}

export interface Policy {
  ownerLeaseTtlMs: number;
  /**
   * How long an owner's harness can go without any `tt` activity (last_seen_at)
   * before a waiting peer may take over via `owner_idle`. The owner's harness
   * process is still alive (so this is not `owner_gone`/`owner_timeout`); the
   * takeover is gated on an actively-waiting peer, so a long solo edit with no
   * peers waiting is never disturbed.
   */
  ownerActivityTtlMs: number;
  heartbeatIntervalMs: number;
  claimTtlMs: number;
  waitForTurnMaxWaitMs: number;
  waitForTurnPollMs: number;
  waitForEventsMaxWaitMs: number;
  waitForEventsPollMs: number;
  waitForEventsBatchLimit: number;
  presenceTtlMs: number;
  waiterGraceMs: number;
  idleRoomTtlMs: number;
}

export interface PathRoom {
  room_id: string;
  canonical_path: string;
  sequence_index: number;
  owner: AgentId | null;
  reserved_for: AgentId | null;
  pending_handoff_event_seq: number | null;
  turn_id: number;
  lease_id: string | null;
  lease_expires_at: string | null;
  claim_expires_at: string | null;
  state: RoomState;
  updated_at: string;
  lifecycle?: RoomDownPhase;
  move?: "moving" | "moved" | "destination";
  /** Archived rooms keep their identity and history. */
  archived_at?: string | null;
}

export interface RoomMember {
  room_id: string;
  agent_id: AgentId;
  ordinal: number;
  joined_at: string;
  last_seen_at: string;
  last_wait_at: string | null;
  wait_intent: WaitIntent | null;
  host_id: string | null;
  pid: number | null;
  process_started_at: string | null;
  session_kind: SessionKind;
  display_name: string | null;
  harness_name: string | null;
  harness_session_id: string | null;
  harness_host_id: string | null;
  harness_pid: number | null;
  harness_process_started_at: string | null;
  last_park_hint_event_seq: number | null;
  standby_transport: StandbyTransport | null;
  standby_workspace_id: string | null;
  standby_surface_id: string | null;
  standby_generation: number;
  standby_wake_pending: boolean;
  standby_registered_at: string | null;
  standby_last_error: string | null;
  standby_delivered_at: string | null;
  wake_workspace_id: string | null;
  wake_surface_id: string | null;
  wake_endpoint_session_id: string | null;
  wake_endpoint_generation: number;
  wake_endpoint_recorded_at: string | null;
  wake_interrupt_delivered_at: string | null;
  status: "active" | "inactive";
  // Whether the member's harness process is still running on this host;
  // unknown for other hosts or missing process identity.
  process_liveness: "alive" | "gone" | "unknown";
  // Whether a message can start a turn for the member now (live receiver,
  // native wake endpoint, or cmux standby). Absent from older servers.
  wakeable?: boolean;
  // A live member that has read room messages before (a wait or a hook), so a
  // message is held for its next check-in even when nothing can wake it.
  checks_in?: boolean;
  invited_by?: AgentId | null;
}

export type EventType =
  | "join"
  | "leave"
  | "claim"
  | "release"
  | "pass"
  | "takeover"
  | "close"
  | "kick"
  | "kick_stop"
  | "invite"
  | "room_closing"
  | "down_requested"
  | "room_parked"
  | "room_stopping"
  | "room_down_cancelled"
  | "room_down"
  | "room_reopened"
  | "room_archived"
  | "room_restored"
  | "room_resumed"
  | "room_handoff_saved"
  | "room_moved"
  | "blocker_added"
  | "blocker_withdrawn"
  | "goal_added"
  | "goal_closed"
  | "goal_confirmed"
  | "goal_updated"
  | "blocker_confirmed"
  | "session_superseded"
  | "reservation_expired"
  | "keeper_changed"
  | "liaison_set"
  | "worker_held"
  | "worker_attention"
  | "worker_interrupted"
  | "worker_approval_denied"
  | "worker_steered"
  | "pane_handoff"
  | "room_idle_check"
  | "room_idle_wait"
  | "room_idle_escalated"
  | "message_sent";

export type DeliveryHint = "normal" | "interrupt";

export interface MessagePayload {
  dependency_actor?: string;
  dependency_id?: string;
  body: string;
  /** Total UTF-8 byte length when returned in a bounded preview (e.g. tt wait, worker view, portal). */
  body_bytes?: number;
  /** True when `body` in this response is a bounded preview of a larger or NUL-containing stored body. */
  body_truncated?: boolean;
  /** Exact read command for retrieving the full stored body without acknowledging receipt. */
  read_command?: string;
  /** Open blockers to review when this room resumes or reopens. */
  blocker_review_count?: number;
  delivery_hint: DeliveryHint;
  // Present when several named agents share one message instead of to_agent_id.
  recipients?: AgentId[];
  // Agents an operator's room message was delivered to; display only.
  sent_to?: AgentId[];
  // Stored images, in the order the message numbers them.
  attachments?: MessageAttachment[];
  // Server approval audit ID, never a reply token.
  approval_id?: string;
  // A visitor's question (tt room ask), and an answer to one (tt msg reply).
  request_id?: string;
  /** Portal client request ID bound at persistence time for exact pending-row reconciliation. */
  client_request_id?: string;
  in_reply_to?: string;
  resolves?: string;
  /** Idle stall episode key bound to a room_idle_check event for dispatch-time stale revalidation. */
  idle_episode_key?: string;
  keeper_alias?: string;
  /** Event-time verified registered keeper attribution for authorized traffic views; never grants room designation. */
  traffic_source_keeper?: { inbox: string; alias: string; cross_group?: boolean };
}

export interface ReadMessageBodyInput {
  room_id: string;
  event_seq: number;
  agent_id: string;
  process_metadata?: Partial<ProcessMetadata>;
  offset?: number;
  limit?: number;
}

export interface ReadMessageBodyResult {
  room_id: string;
  event_seq: number;
  body: string;
  body_bytes: number;
  offset: number;
  next_offset: number | null;
  has_nul: boolean;
  from_agent_id: string | null;
  created_at: string;
}

export interface ReadKeeperConversationMessageInput {
  seq: number;
  agent_id: string;
  process_metadata?: Partial<ProcessMetadata>;
  offset?: number;
  limit?: number;
}

export interface ReadKeeperConversationMessageResult {
  seq: number;
  request_id: string;
  direction: "question" | "reply";
  from_agent_id: string;
  body: string;
  body_bytes: number;
  offset: number;
  next_offset: number | null;
  has_nul: boolean;
  created_at: string;
}

export type InviteMode = "headless" | "pane";

export interface RoomInvite {
  invite_id: string;
  room_id: string;
  harness: string;
  mode: InviteMode;
  invited_by: AgentId;
  worker_id: string | null;
  model: string | null;
  restricted: boolean;
  joined_agent_id: AgentId | null;
  joined_at: string | null;
  created_at: string;
}

export interface RoomInviteEvent {
  invite_id: string;
  harness: string;
  mode: InviteMode;
  worker_id?: string | null;
  model?: string | null;
  restricted?: boolean;
}

export interface CreateRoomInviteInput {
  invite_id?: string;
  room_id: string;
  invited_by: AgentId;
  harness: string;
  mode: InviteMode;
  worker_id?: string | null;
  model?: string | null;
  restricted?: boolean;
  /** When false, reserves the room_invites row without emitting the transcript event yet. */
  emit_event?: boolean;
}

export interface CreateRoomInviteResult {
  invite: RoomInvite;
  event_seq: number | null;
}

export interface RoomEvent {
  event_seq: number;
  event_id: string;
  room_id: string;
  turn_id: number;
  event_type: EventType;
  from_agent_id: AgentId | null;
  to_agent_id: AgentId | null;
  handoff: Handoff | null;
  reason: string | null;
  created_at: string;
  payload: MessagePayload | null;
  goal?: RoomGoalEvent;
  blocker?: RoomBlockerEvent;
  invite?: RoomInviteEvent;
}

export interface JoinPathInput {
  agent_id: AgentId;
  context_path: string;
  /** Join exactly this existing room instead of resolving context_path. */
  room_id?: string;
  force_new?: boolean;
  process_metadata?: ProcessMetadata;
  /** An explicit join may restore this session's lost membership. */
  recover?: boolean;
  /** Only set for an explicit join from an unmanaged session. */
  reopen_down?: boolean;
  /** A direct interactive join may restore a room; background joins must not. */
  reopen_archived?: boolean;
  /** Check for a live room resuming when the caller explicitly enters it. */
  resume_if_idle?: boolean;
  /** Credentials from earlier joins, by room id. */
  recovery_credentials?: Record<string, string>;
  /** Optional invite token passed from tt room invite; never trusted if unmatched. */
  invite_id?: string;
}

/** How a lost membership was restored by its own session's join. */
export interface JoinRecovery {
  lost_at: string;
  hook_reason: string | null;
  evidence: "credential" | "process_identity" | "session_start";
  /** Read the room's events after this one: they were not received before the loss. */
  replay_from_event_seq: number;
  gap?: { from_event_seq: number; to_event_seq: number };
  /** Receipts for events the room no longer has; those deliveries are gone. */
  dropped_receipts?: number;
}

/** What a lost member's recovery notice did; queued is not delivered. */
export type RecoveryNoticeStatus =
  | "injected" | "queued" | "ambiguous" | "unreachable" | "process_not_running" | "process_unknown"
  | "already_sent" | "recovered";

/** A member whose harness reported its session ended, still recoverable. */
export interface LostMember {
  agent_id: AgentId;
  harness_name: string;
  /** Whether the lost process hosted one session or several, such as a Codex app-server. */
  process_kind: "single_session" | "shared_host" | null;
  /** The lost session's process as read now, as for a member. */
  process_liveness: "alive" | "gone" | "unknown";
  lost_at: string;
  hook_reason: string | null;
  notice_status: string | null;
  notice_at: string | null;
}

/** A recipient that was not woken: the message waits for it to recover. */
export interface HeldRecipient {
  agent_id: AgentId;
  reason: "member_lost";
  lost_at: string;
  notice?: RecoveryNoticeStatus;
}

export interface JoinPathResult {
  agent_id: AgentId;
  room_id: string;
  canonical_path: string;
  requested_path: string;
  workspace_root: string;
  joined_existing_room: boolean;
  cursor_event_seq: number;
  warning?: string;
  members: Array<Pick<RoomMember, "agent_id" | "status" | "last_seen_at">>;
  policy: Policy;
  room_state: PathRoom;
  handoff_template: Handoff;
  room_handoff?: RoomHandoffPointer;
  keeper?: KeeperInboxSummary | null;
  recovered?: JoinRecovery;
  /** Issued once per session; keep it private to recover after a loss. */
  recovery_credential?: string;
}

export interface LeaveRoomInput {
  agent_id: AgentId;
  room_id: string;
}

export interface LeaveRoomResult {
  status: "left" | "room_deleted";
  room_id: string;
  canonical_path: string;
  remaining_members: number;
}

export type KickMemberProof = Pick<RoomMember,
  "joined_at" | "harness_session_id" | "harness_host_id" | "harness_pid" | "harness_process_started_at" |
  "host_id" | "pid" | "process_started_at">;

export interface KickMemberInput {
  agent_id: AgentId;
  room_id: string;
  target_agent_id: AgentId;
  force?: boolean;
  reason?: string;
  stop_target?: KickMemberProof;
  /** Portal removal is membership-only and must not retire the room. */
  preserve_room?: boolean;
  unmanaged_joined_at?: string;
}

export interface KickMemberResult {
  status: "kicked" | "room_deleted";
  room_id: string;
  canonical_path: string;
  kicked_agent_id: AgentId;
  remaining_members: number;
  target_was_owner: boolean;
  target_was_reserved_for: boolean;
}

export interface WaitForTurnInput {
  agent_id: AgentId;
  room_id: string;
  max_wait_ms?: number;
  auto_claim?: boolean;
  allow_solo_claim?: boolean;
  mode?: WaitMode;
  include_events?: boolean;
  after_event_seq?: number;
  target_agent_id?: TargetAgentFilter;
  process_metadata?: ProcessMetadata;
  // When false, an advisory `takeover_available` (reason `owner_idle`, owner
  // still alive) does not end the wait; ownership hazards always do.
  advisory_takeover_wake?: boolean;
}

export interface RegisterReceiverInput {
  agent_id: AgentId;
  room_id: string;
  receiver_id: string;
  harness_session_id?: string | null;
  host_id: string;
  pid: number;
  process_started_at: string;
  cursor_event_seq: number;
}

export interface HeartbeatReceiverInput {
  agent_id: AgentId;
  room_id: string;
  receiver_id: string;
  cursor_event_seq: number;
}

export interface UnregisterReceiverInput {
  agent_id: AgentId;
  room_id: string;
  receiver_id: string;
  cursor_event_seq: number;
}

export interface RoomReceiver {
  room_id: string;
  agent_id: AgentId;
  receiver_id: string;
  harness_session_id: string | null;
  host_id: string;
  pid: number;
  process_started_at: string;
  cursor_event_seq: number;
  generation: number;
  registered_at: string;
  heartbeat_at: string;
  liveness: "alive" | "gone" | "unknown";
}

export interface RegisterReceiverResult {
  status: "receiver_registered";
  receiver: RoomReceiver;
}

export interface HeartbeatReceiverResult {
  status: "receiver_heartbeat" | "receiver_replaced";
  updated: boolean;
}

export interface UnregisterReceiverResult {
  status: "receiver_unregistered" | "receiver_replaced";
  removed: boolean;
}

export interface RegisterStandbyInput {
  agent_id: AgentId;
  room_id: string;
  transport: StandbyTransport;
  workspace_id?: string | null;
  surface_id?: string | null;
  process_metadata?: ProcessMetadata;
}

export interface RegisterStandbyResult {
  status: "standby_registered";
  room_id: string;
  agent_id: AgentId;
  wait_intent: "parked";
  transport: StandbyTransport;
  generation: number;
  can_self_wake: boolean;
  // How this session will be woken, in delivery order; no addresses or secrets.
  wake_transports: NativeWakeTransportName[];
}

export type WaitWakeReason = "turn" | "event" | "timeout" | "closed";

export interface WaitForTurnEventFields {
  events: RoomEvent[];
  cursor_event_seq: number;
  wake_reason: WaitWakeReason;
}

export type WaitForTurnCoreResult =
  | {
      status: "your_turn";
      room_id: string;
      turn_id: number;
      lease_id: string;
      handoff: Handoff | null;
      from_agent_id: AgentId | null;
      reason: "direct_pass" | "sequence" | "open_claim" | "already_owner";
    }
  | {
      status: "not_yet";
      room_state: RoomState;
      turn_id: number;
      current_owner?: AgentId;
      reserved_for?: AgentId;
      lease_expires_at?: string;
      claim_expires_at?: string;
      reason?: "auto_claim_disabled" | "lost_turn" | "solo_room";
      hint?: string;
    }
  | {
      status: "takeover_available";
      room_id: string;
      turn_id: number;
      room_state:
        | "owned"
        | "reserved"
        | "stale_owner"
        | "owner_gone"
        | "owner_idle"
        | "recipient_gone";
      reason:
        | "claim_timeout"
        | "owner_timeout"
        | "owner_gone"
        | "owner_idle"
        | "recipient_gone";
      current_owner?: AgentId;
      reserved_for?: AgentId;
    }
  | {
      status: "closed";
      room_id: string;
    };

export type WaitForTurnResult = WaitForTurnCoreResult &
  Partial<WaitForTurnEventFields>;

export interface OwnerMutationInput {
  room_id: string;
  agent_id: AgentId;
  lease_id: string;
  expected_turn_id: number;
  process_metadata?: ProcessMetadata;
}

export interface HeartbeatResult {
  status: "ok";
  room_id: string;
  turn_id: number;
  lease_id: string;
  lease_expires_at: string;
}

export type RelinquishOwnershipResult =
  | {
      status: "relinquished";
      room_id: string;
      event_seq: number;
    }
  | {
      status: "retained";
      room_id: string;
    }
  | {
      status: "noop";
      room_id: string;
    };

export interface ReleaseStickInput extends OwnerMutationInput {
  handoff: Handoff;
}

export interface ReleaseStickResult {
  status: "released";
  room_id: string;
  reserved_for: AgentId | null;
  event_seq: number;
  no_active_waiters: boolean;
  parked_hinted: AgentId[];
}

export interface PassStickInput extends OwnerMutationInput {
  to_agent_id: AgentId;
  handoff: Handoff;
  operator_override?: boolean;
}

export interface PassStickResult {
  status: "passed";
  room_id: string;
  reserved_for: AgentId;
  event_seq: number;
  routed_to_parked: boolean;
}

export interface TakeoverStickInput {
  agent_id: AgentId;
  room_id: string;
  expected_turn_id: number;
  reason: string;
  operator_override?: boolean;
  process_metadata?: ProcessMetadata;
}

export interface TakeoverStickResult {
  status: "your_turn";
  room_id: string;
  turn_id: number;
  lease_id: string;
  revoked_agent_id: AgentId | null;
  reason:
    | "claim_timeout"
    | "owner_timeout"
    | "owner_gone"
    | "owner_idle"
    | "recipient_gone"
    | "operator_override";
}

export interface GetRoomStateInput {
  room_id: string;
  read_only?: boolean;
  agent_id?: AgentId;
  process_metadata?: ProcessMetadata;
  include_all?: boolean;
}

export interface GetRoomStateResult {
  room: PathRoom;
  keeper?: KeeperInboxSummary | null;
  members: RoomMember[];
  lost_members?: LostMember[];
  cursor_event_seq: number;
  hidden?: {
    members: HiddenRowsSummary;
  };
}

export interface GetRoomEventsInput {
  room_id: string;
  agent_id?: AgentId;
  after_event_seq?: number;
  limit?: number;
  process_metadata?: ProcessMetadata;
  include_all?: boolean;
}

export interface GetRoomEventsViewResult {
  events: RoomEvent[];
  hidden?: {
    events: HiddenRowsSummary;
  };
}

export interface GetRoomHealthInput {
  context_path: string;
  agent_id?: AgentId;
  process_metadata?: ProcessMetadata;
  include_all?: boolean;
}

export interface GetRoomHealthResult {
  room: PathRoom;
  members: RoomMember[];
  receivers: RoomReceiver[];
  wake_endpoints: NativeWakeEndpointSummary[];
  cursor_event_seq: number;
  pending_handoff: RoomEvent | null;
  takeover: RoomHealthTakeover;
  hidden?: {
    members: HiddenRowsSummary;
  };
}

export interface RoomHealthTakeover {
  available: boolean;
  reason?:
    | "claim_timeout"
    | "owner_timeout"
    | "owner_gone"
    | "owner_idle"
    | "recipient_gone";
  room_state?: RoomState;
  current_owner?: AgentId;
  reserved_for?: AgentId;
}

export interface SendMessageInput {
  agent_id: AgentId;
  room_id: string;
  body: string;
  to_agent_id?: AgentId | null;
  // Several named recipients share one room message instead of one event each.
  // Mutually exclusive with to_agent_id.
  to_agent_ids?: AgentId[];
  delivery_hint?: DeliveryHint;
  /** Stored images (see attachments.ts); the body may be empty when present. */
  attachments?: MessageAttachment[];
  resolves?: string;
  /** Portal client request ID bound at persistence time for exact pending-row reconciliation. */
  client_request_id?: string;
  process_metadata?: ProcessMetadata;
}

export type GoalOutcome = "done" | "failed" | "withdrawn";

export interface RoomGoal {
  dependency_id?: string;
  goal_id: string;
  room_id: string;
  set_goal_id: string | null;
  brief: string;
  completion_criterion: string;
  created_by: AgentId;
  created_at: string;
  status: "open" | GoalOutcome;
  evidence: string | null;
  closed_by: AgentId | null;
  closed_at: string | null;
  closure_event_seq: number | null;
  needs_reconfirm?: true;
}

export interface SetGoalChild {
  room_id: string;
  room_name: string;
  canonical_path: string;
  in_set: boolean;
  goal_id: string;
  brief: string;
  status: "open" | GoalOutcome;
  evidence: string | null;
  created_at: string;
  closed_at: string | null;
}

export interface SetGoalRollup {
  total: number;
  open: number;
  done: number;
  failed: number;
  withdrawn: number;
  outside_set: number;
  rooms_in_set: number;
  rooms_with_goals: number;
  children: SetGoalChild[];
  needs_reconfirm?: number;
}

export interface SetGoal {
  goal_id: string;
  set_name: string;
  brief: string;
  completion_criterion: string;
  created_by: AgentId;
  created_at: string;
  status: "open" | GoalOutcome;
  evidence: string | null;
  closed_by: AgentId | null;
  closed_at: string | null;
  set_removed_at: string | null;
}

export interface SetGoalWithRollup extends SetGoal {
  rollup: SetGoalRollup;
}

/** The durable facts published when a goal changes. */
export type RoomGoalEvent =
  | { goal_id: string; set_goal_id?: string | null; status: "open"; brief: string; completion_criterion: string }
  | { goal_id: string; set_goal_id?: string | null; status: GoalOutcome; evidence: string }
  | { goal_id: string; set_goal_id?: string | null; status: "confirmed" }
  | {
      goal_id: string; set_goal_id?: string | null; status: "updated";
      brief: string; completion_criterion: string;
      previous_brief: string; previous_completion_criterion: string;
    };

export type RoomBlockerEvent =
  | { blocker_id: string; goal_id: string | null; status: "open"; body: string }
  | { blocker_id: string; goal_id: string | null; status: "withdrawn"; reason: string }
  | { blocker_id: string; goal_id: string | null; status: "confirmed" };

export type KeeperTransport = VisitorReturnTransportName | "server_codex";

export type KeeperDeliveryState = "reachable" | "catch_up_only" | "not_enabled";

export interface KeeperInboxSummary {
  alias: string;
  agent_id: AgentId;
  transport: KeeperTransport;
  reachable: boolean;
  delivery_state?: KeeperDeliveryState;
  reattached?: boolean;
}

export interface KeeperApprovalRequest {
  caller: Pick<KeeperInboxSummary, "alias" | "agent_id" | "transport"> & { pid: number };
  previous?: Pick<KeeperInboxSummary, "agent_id" | "reachable"> & { pid?: number };
  /**
   * True only when the caller reports the same keeper continuity as the existing
   * inbox and the previously registered process is definitely gone (never unknown or live).
   */
  same_session?: boolean;
  rooms: Array<{ room_id: string; canonical_path: string }>;
  /** Saved sets whose keeper approval moves with a transferred inbox. */
  sets?: string[];
  /** Present for a set-wide approval: every folder of the set and what approving does to it. */
  set?: { name: string; folders: SetKeeperFolder[] };
}

/**
 * One folder of a saved set as a set-wide keeper approval sees it. `approved`
 * says whether the set's current approval already covers the path.
 */
export interface SetKeeperFolder {
  canonical_path: string;
  room_id: string | null;
  approved: boolean;
  /**
   * designate: approving gives the room this keeper; designated: it just got it;
   * already: it has it; kept: another keeper stays; member: the keeper is a
   * member there; not_open: no open room yet.
   */
  action: "designate" | "designated" | "already" | "kept" | "member" | "not_open";
  keeper_alias?: string;
}

export interface SetKeeperOutcome {
  set_name: string;
  alias: string;
  folders: SetKeeperFolder[];
}

/** A saved set's keeper approval and how the current roster compares with it. */
export interface SetKeeperState {
  set_name: string;
  status: "none" | "approved" | "needs_renewal";
  keeper: (KeeperInboxSummary & { approved_at: string }) | null;
  approved_paths: string[];
  /** Roster paths the approval does not cover yet (added or moved folders). */
  new_paths: string[];
  /** Rooms of the set designated to a different keeper; set approval leaves them unchanged. */
  other_keeper_rooms: Array<{ canonical_path: string; room_id: string; alias: string }>;
}

export interface PendingKeeperApproval {
  request: KeeperApprovalRequest;
  commit(): KeeperInboxSummary;
  rememberDecline?(): void;
  registerForManualApproval?(): void;
}

export interface KeeperApprovalResult {
  keeper_approval: "approved" | "declined" | "needs_operator" | "pending" | "preserved" | "changed" | "covered";
  keeper_message: string;
}

export interface PendingSetKeeperApproval extends PendingKeeperApproval {
  /** Filled in by a successful commit. */
  outcome?: SetKeeperOutcome;
}

export type SetKeeperPreparation =
  /** The approval held by this inbox covers the roster; keeperless approved rooms were designated. */
  | { kind: "covered"; outcome: SetKeeperOutcome }
  /** Nothing to ask: another inbox holds the set's approval, or no new folder could get this keeper. */
  | { kind: "preserved"; holder: string | null; outcome: SetKeeperOutcome }
  /** This session already had an automatic request for this roster. */
  | { kind: "prior"; status: "requested" | "declined" | "needs_operator" | "approved"; alias: string; registered: boolean; outcome: SetKeeperOutcome }
  | { kind: "pending"; pending: PendingSetKeeperApproval; outcome: SetKeeperOutcome };

export interface RoomKeeperSummary extends KeeperInboxSummary {
  room_id: string;
  pending: number;
  unconfirmed: number;
  failed: number;
  /** Currently actionable, sendable failures eligible for automatic same-session recovery. */
  recoverable_failed?: number;
  /** Currently actionable, sendable failures requiring manual review (will not auto-resend). */
  manual_failed?: number;
  /** Provably pre-upgrade (legacy) subset of `manual_failed`. */
  legacy_failed?: number;
  /** Currently actionable unacknowledged dispatching rows outside readable held items. */
  in_flight_unknown?: number;
  /** Most recent unacknowledged actionable failure code on the current keeper incarnation, if any. */
  failed_error?: string | null;
  /** Number of currently overdue open blockers (age >= 15m or expired wait) in this room. */
  overdue_blockers?: number;
}

export type OverdueBlockerState =
  | "queued_unacked"
  | "acked_no_disposition"
  | "waiting_for_operator"
  | "no_keeper"
  | "keeper_unreachable"
  | "wake_unavailable_or_unknown"
  | "legacy_review";

export interface OverdueBlockerWaitView {
  wait_id: number;
  review_at: string;
  expired: boolean;
  created_at: string;
  created_by_agent_id: string;
  asked_operator: boolean;
  /** Private wait reason: populated ONLY for the operator or the room's verified current designated keeper. */
  reason?: string;
}

export interface OverdueBlockerSummary {
  room_id: string;
  room_name: string;
  room_path: string;
  blocker_id: string;
  created_at: string;
  age_ms: number;
  age_label: string;
  provenance: "tracked" | "legacy";
  state: OverdueBlockerState;
  state_label: string;
  keeper_alias: string | null;
  keeper_reachable: boolean;
  original_delivery_status: string | null;
  original_acknowledged_at: string | null;
  check_status: "none" | "dispatching" | "queued" | "woken" | "ambiguous" | "failed" | "acked";
  check_kind: "initial_overdue" | "wait_expired" | null;
  check_due_at: string | null;
  check_claimed_at: string | null;
  check_acknowledged_at: string | null;
  check_error?: string | null;
  explicit_wait?: OverdueBlockerWaitView | null;
  next_action: string;
}

export interface KeeperBlockerWaitRecord {
  wait_id: number;
  room_id: string;
  blocker_id: string;
  review_at: string;
  reason: string;
  asked_operator: boolean;
  created_at: string;
  created_by_agent_id: string;
  superseded_wait_ids: number[];
}

export interface KeeperOverdueBlockerSweepResult {
  checked_rooms: number;
  reserved_checks: number;
  dispatched_batches: number;
  delivered_batches: number;
  failed_batches: number;
  ambiguous_batches: number;
  skipped_muted: number;
  skipped_legacy: number;
}

export interface KeeperInboxRoomGap {
  room_id: string;
  path: string;
  open_blockers: number;
  open_blocker_ids: string[];
  pending_deliveries: number;
  failed_deliveries: number;
  recoverable_failed_deliveries: number;
  manual_failed_deliveries: number;
  legacy_failed_deliveries: number;
  in_flight_deliveries: number;
  idle_wait: {
    open_goal_ids: string[];
    open_blocker_ids: string[];
    reason: string;
  } | null;
}

export interface KeeperInboxDeliveryGaps {
  pending_notices: number;
  failed_notices: number;
  recoverable_failed_notices: number;
  manual_failed_notices: number;
  legacy_failed_notices: number;
  in_flight_notices: number;
  pending_replies: number;
  failed_replies: number;
  recoverable_failed_replies: number;
  manual_failed_replies: number;
  legacy_failed_replies: number;
  in_flight_replies: number;
  rooms: KeeperInboxRoomGap[];
}

/** Versioned fence pinning a room's keeper, revision, and pending delivery set before a move. */
export interface RoomKeeperMoveFence {
  v: 1;
  current_inbox: string | null;
  revision: number | null;
  pending_digest: string;
}

/** Snapshot of a room's current keeper move fence and delivery impact (pending vs dispatching). */
export interface RoomKeeperMoveState {
  keeper_alias: string | null;
  keeper_inbox: string | null;
  revision: number | null;
  pending_deliveries: number;
  dispatching_deliveries: number;
  pending_digest: string;
}

export type KeeperLivenessStatus = "unverified" | "process_mismatch";

export interface KeeperListDeliveryIssues {
  pending: number;
  recoverable_failed: number;
  manual_failed: number;
  in_flight_unknown: number;
}

export interface KeeperRecoverySweepFailure {
  kind: "notice" | "reply";
  event_seq: number;
  request_id?: string;
  error: string;
}

export interface KeeperRecoverySweepResult {
  dispatched_notices: number;
  dispatched_replies: number;
  superseded_notices: number;
  superseded_replies: number;
  deferred_settled: number;
  mismatch_keepers: string[];
  failed_dispatches: KeeperRecoverySweepFailure[];
}

/** One registered keeper inbox, with everything it keeps. */
export interface KeeperListEntry extends KeeperInboxSummary {
  /**
   * Opaque token for this exact registration: the inbox and the session and process
   * behind it. It changes when the alias is registered again or transferred.
   */
  incarnation: string;
  /** Portal-only opaque conversation identity, stable across same-session reattach. */
  conversation_inbox?: string;
  /** The harness half of the agent id, e.g. `codex`. */
  harness: string;
  /** When the inbox last acknowledged a delivery; null when it never has. Inboxes record no other activity. */
  last_acknowledged_at: string | null;
  /**
   * Present when liveness is neither live nor definitely gone:
   * - `unverified`: process inspection failed (e.g. sandboxed ps) or inbox belongs to another host.
   * - `process_mismatch`: the recorded PID is live on this host with a different start time (needs attention).
   */
  liveness_status?: KeeperLivenessStatus;
  /** Present when the current registration has unacknowledged pending, failed, or in-flight delivery issues. */
  delivery_issues?: KeeperListDeliveryIssues;
  rooms: Array<{ room_id: string; path: string; name: string }>;
  /** Saved sets this inbox holds the keeper approval for. */
  sets: string[];
}

export interface RoomBlocker {
  dependency_id?: string;
  blocker_id: string;
  goal_id?: string | null;
  room_id: string;
  author_agent_id: AgentId;
  body: string;
  created_at: string;
  closed_at: string | null;
  closed_by_agent_id: AgentId | null;
  withdrawal_reason: string | null;
  resolution_event_seq: number | null;
  needs_reconfirm?: true;
  /** Present when this open blocker is overdue (>= 15m) or has an active explicit wait. */
  overdue?: OverdueBlockerSummary;
}

export interface AskRoomInput {
  agent_id: AgentId;
  room_id: string;
  /** "room" asks every live agent; otherwise agent ids, or display or
   * harness names that each match exactly one agent. */
  to: "room" | string[];
  body: string;
  /** Deduplicates a retry by the same requester. */
  request_key?: string;
  /** Optional native return address (claude_inbox or codex_queue) for reply pushes. */
  return_address?: VisitorReturnAddressInput;
  process_metadata?: ProcessMetadata;
}

export type VisitorReturnTransportName = "claude_inbox" | "codex_queue" | "antigravity_app";

export interface VisitorReturnAddressInput {
  transport: VisitorReturnTransportName;
  address: string;
  secret: string | null;
  harness_session_id?: string | null;
  host_id?: string | null;
  pid?: number | null;
  process_started_at?: string | null;
}

/** Public view of a recorded return address: never carries address or secret. */
export interface VisitorReturnAddressSummary {
  transport: VisitorReturnTransportName;
}

export type VisitorReplyDeliveryStatus =
  | "pending"
  | "woken"
  | "queued"
  | "ambiguous"
  | "failed";

export interface VisitorReplyDelivery {
  event_seq: number;
  transport: VisitorReturnTransportName;
  status: VisitorReplyDeliveryStatus;
  error?: string;
  error_detail?: string;
  attempted_at: string | null;
  /** Set only when the requester session acknowledges the pushed envelope with tt ack. */
  received_at: string | null;
}

export interface AskRoomResult extends SendMessageResult {
  request_id: string;
  room_id: string;
  recipients: AgentId[];
  /** True when request_key matched an earlier identical request. */
  deduplicated: boolean;
  /** Public summary of the recorded return address, when one was captured. */
  return_address?: VisitorReturnAddressSummary;
}

export interface ReplyToRequestInput {
  agent_id: AgentId;
  request_id: string;
  body: string;
  process_metadata?: ProcessMetadata;
}

export interface ReplyToRequestResult {
  request_id: string;
  room_id: string;
  event_seq: number;
  event_id: string;
  created_at: string;
  /** Return-address push status for this reply, when the request recorded one and the requester is not a room member. */
  return_delivery?: VisitorReplyDelivery;
}

export interface RequestRepliesInput {
  request_id: string;
  after_event_seq?: number;
  limit?: number;
}

export interface RequestRecipientStatus {
  agent_id: AgentId;
  /** Still a member of the request's room. */
  in_room: boolean;
  /** The wake attempt that dispatched this request, while still on record;
   * null when a later attempt replaced it. Never proof it was read. */
  delivery: MessageDelivery | null;
  /** When this agent's tt received the request (its wait, or an acknowledged
   * envelope); not proof the model read or acted on it. Null means no receipt
   * is on record: receipts go when a member leaves. */
  received_at: string | null;
  /** Age of this unread request at the current recipient, until receipt or reply. */
  waiting_ms?: number;
  /** Whether this agent has answered with tt msg reply. */
  replied: boolean;
}

export interface RequestRepliesResult {
  request_id: string;
  room_id: string;
  requester_agent_id: AgentId;
  recipients: AgentId[];
  /** Each recipient's delivery, receipt, and reply state, separately. */
  recipient_status: RequestRecipientStatus[];
  request_event_seq: number;
  replies: RoomEvent[];
  /** Pass as after_event_seq to read the next page or later replies. */
  cursor_event_seq: number;
  has_more: boolean;
  /** Public summary of the recorded return address, when one was captured on ask. */
  return_address?: VisitorReturnAddressSummary;
  /** Return-address push delivery and receipt state per returned reply (failed sends never carry received_at). */
  return_deliveries?: VisitorReplyDelivery[];
}

export interface MessageDelivery {
  agent_id: AgentId;
  status: MessageDeliveryStatus;
  transport?: NativeWakeTransportName;
  state?: "woken" | "queued" | "steered" | "ambiguous" | "failed";
  /** Confirmed harness turn ID on the target session (distinct from room receipt). */
  turn_id?: string;
  error?: string;
  /** Where delivery failed and why, e.g. "connect:EPERM" or "exit:1 rpc:-32603". */
  error_detail?: string;
  interrupt_status?: "injected" | "unsupported";
}

export type MessageDeliveryStatus =
  | "receiver"
  | "endpoint"
  | "pending"
  | "unreachable";

export interface MessageReceipt {
  event_seq: number;
  agent_id: AgentId;
  delivered_at: string;
}

export interface SendMessageResult {
  warning?: string;
  passive_broadcast?: boolean;
  hint?: string;
  event_seq: number;
  resolves?: string;
  deduplicated?: boolean;
  event_id: string;
  created_at: string;
  delivery_status?: MessageDeliveryStatus;
  delivery_target?: AgentId;
  delivery_error?: string;
  delivery_error_detail?: string;
  delivery_transport?: NativeWakeTransportName;
  delivery_state?: "woken" | "queued" | "steered" | "ambiguous" | "failed";
  /** Confirmed harness turn ID on the target session for a single recipient (distinct from room receipt). */
  delivery_turn_id?: string;
  interrupt_status?: "injected" | "unsupported";
  // Every agent this message was routed to, in send order. A single directed
  // message also fills the delivery_* fields above for existing callers.
  deliveries?: MessageDelivery[];
  held?: HeldRecipient[];
}

export interface RegisterNativeWakeEndpointInput {
  agent_id: AgentId;
  room_id: string;
  transport: NativeWakeTransportName;
  address: string;
  secret: string | null;
  harness_session_id: string;
  host_id: string;
}

export interface RegisterNativeWakeEndpointResult {
  status: "native_wake_endpoint_registered";
  transport: NativeWakeTransportName;
  generation: number;
}

// Public view of a native wake endpoint: never carries the address or secret.
export interface NativeWakeEndpointSummary {
  agent_id: AgentId;
  transport: NativeWakeTransportName;
  recorded_at: string;
  last_attempt_at: string | null;
  last_status: NativeWakeState | "failed" | null;
  last_error: string | null;
  /** Where the last attempt failed and the system's code, e.g. "connect:EPERM". */
  last_error_detail: string | null;
  /** Receipt for the event that triggered the latest delivery attempt, if retained. */
  last_received_at?: string | null;
}

export interface RegisterWakeEndpointInput {
  agent_id: AgentId;
  room_id: string;
  workspace_id: string;
  surface_id: string;
  harness_session_id: string;
}

export interface RegisterWakeEndpointResult {
  status: "wake_endpoint_registered";
  generation: number;
}

export interface InspectStopGuardInput {
  context_path: string;
  harness_session_id: string;
}

export type StopGuardInspection =
  | {
      blocked: false;
      reason: "no_room" | "room_closed" | "not_a_member" | "no_live_grant";
    }
  | {
      blocked: true;
      reason: "owner" | "reservation";
      agent_id: AgentId;
      room_id: string;
      canonical_path: string;
      turn_id: number;
      expires_at: string;
    };

export type EventTypeFilter = EventType | EventType[];

export type TargetAgentFilter = "self" | "any" | AgentId;

export interface WaitForEventsInput {
  agent_id?: AgentId;
  room_id: string;
  after_event_seq?: number;
  event_type?: EventTypeFilter;
  target_agent_id?: TargetAgentFilter;
  from_agent_id?: AgentId;
  max_wait_ms?: number;
  process_metadata?: ProcessMetadata;
  /** Ends the long-poll early with no events, e.g. when a watcher is stopped. */
  signal?: AbortSignal;
}

export interface WaitForEventsResult {
  events: RoomEvent[];
  cursor_event_seq: number;
}

export interface ListRoomsInput {
  context_path?: string;
  include_archived?: boolean;
  read_only?: boolean;
}

export interface ListRoomsResult {
  rooms: PathRoom[];
}

export interface RoomActivity {
  room_id: string;
  /** Time of the room's newest event, or null for a room without events. */
  last_event_at: string | null;
  /** The newest event that carried a handoff (release, pass, or assign). */
  last_handoff: {
    event_seq: number;
    event_type: EventType;
    from_agent_id: AgentId | null;
    to_agent_id: AgentId | null;
    created_at: string;
    handoff: Handoff;
  } | null;
}

export interface Note {
  note_id: string;
  room_id: string;
  turn_id: number | null;
  author_agent_id: AgentId;
  body: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by_agent_id: AgentId | null;
}

export interface AddNoteInput {
  agent_id: AgentId;
  room_id: string;
  body: string;
  turn_id?: number;
  process_metadata?: ProcessMetadata;
}

export interface AddNoteResult {
  note_id: string;
  room_id: string;
  turn_id: number | null;
  author_agent_id: AgentId;
  created_at: string;
}

export interface ListNotesInput {
  room_id: string;
  agent_id?: AgentId;
  after_note_id?: string;
  include_resolved?: boolean;
  include_all?: boolean;
  limit?: number;
  process_metadata?: ProcessMetadata;
}

export interface ListNotesResult {
  notes: Note[];
  hidden?: {
    notes: HiddenRowsSummary;
  };
}

export interface HiddenRowsSummary {
  older_count: number;
  shown_count: number;
  total_count: number;
  latest_activity_at: string | null;
  horizon_start_at: string | null;
}

export interface KeeperConversationMessage {
  seq: number;
  alias: string;
  inbox: string;
  request_id: string;
  direction: "question" | "reply";
  from: string;
  body: string;
  at: string;
  delivery: "queued" | "delivered" | "held" | "refused" | null;
}

export type PortalTrafficRouteKind = "keeper_ask" | "keeper_delivery" | "visitor_reply";
export type PortalTrafficDeliveryState = "posted" | "woken" | "acknowledged";

export interface PortalTrafficEndpoint {
  kind: "room" | "keeper";
  room_id?: string;
  inbox?: string | null;
  alias?: string | null;
  label: string;
}

export interface PortalTrafficItem {
  id: string;
  event_seq: number;
  route_kind: PortalTrafficRouteKind;
  cursor: string;
  at: string;
  updated_at: string;
  room_id: string;
  event_type: string;
  from: PortalTrafficEndpoint;
  to: PortalTrafficEndpoint;
  actor: string | null;
  summary: string;
  body: string;
  delivery_state: PortalTrafficDeliveryState;
  attempted_at: string | null;
  acknowledged_at: string | null;
  request_id: string | null;
  routable: boolean;
  /** Event-time cross-group ownership: true if room was kept by a different keeper at event time, false if same/unassigned, null if unknown/legacy. */
  cross_group: boolean | null;
}

export interface ListPortalTrafficInput {
  limit?: number;
  before?: string;
  room_id?: string;
  keeper_inbox?: string;
}

export interface ListPortalTrafficResult {
  items: PortalTrafficItem[];
  has_more: boolean;
  next_before: string | null;
}
