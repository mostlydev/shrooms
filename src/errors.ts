import type { RoomState, SetGoalChild } from "./types.js";

export type ProtocolErrorCode =
  | "room_not_found"
  | "event_not_found"
  | "room_archived"
  | "keeper_alias_in_use"
  | "keeper_approval_stale"
  | "keeper_changed"
  | "keeper_registered"
  | "keeper_not_found"
  | "goal_not_found"
  | "goal_closed"
  | "goal_changed"
  | "blocker_not_found"
  | "blocker_limit"
  | "blocker_withdrawn"
  | "blocker_resolved"
  | "room_blocked"
  | "request_not_found"
  | "operation_not_found"
  | "request_id_conflict"
  | "no_peer_keeper"
  | "request_key_conflict"
  | "no_recipients"
  | "not_liaison"
  | "handoff_refused"
  | "not_authorized"
  | "unknown_member"
  | "session_ended"
  | "member_lost"
  | "member_revoked"
  | "stale_batch"
  | "operator_only"
  | "observer_cannot_hold_turn"
  | "unknown_target"
  | "target_active"
  | "portal_restart_in_progress"
  | "portal_restart_failed"
  | "worker_not_found"
  | "worker_busy"
  | "unsupported"
  | "daemon_upgrade_required"
  | "held_delivery_cleared"
  | "held_delivery_changed"
  | "steer_failed"
  | "steer_uncertain"
  | "cannot_kick_self"
  | "invalid_handoff"
  | "stale_lease"
  | "stale_roles"
  | "stale_world"
  | "stale_patch"
  | "map_space_occupied"
  | "turn_mismatch"
  | "takeover_not_available"
  | "takeover_ineligible"
  | "invalid_input"
  | "invalid_body"
  | "invalid_attachment"
  | "body_too_large"
  | "message_too_large"
  | "invalid_delivery_hint"
  | "unknown_recipient"
  | "ambiguous_recipient"
  | "agent_id_required"
  | "invalid_event_type_filter"
  | "room_closed"
  | "room_closing"
  | "room_down"
  | "room_moving"
  | "folder_missing"
  | "outside_home"
  | "headless_access_confirmation_required"
  | "harness_unavailable"
  | "server_not_running"
  | "seat_occupied"
  | "stale_down_attempt"
  | "park_not_requested"
  | "down_not_cancellable"
  | "invalid_turn_id"
  | "invalid_cursor"
  | "invalid_standby_transport"
  | "cmux_endpoint_required"
  | "park_requires_release"
  | "duplicate_listener"
  | "recipient_unreachable"
  | "invalid_wait_mode"
  | "holds_turn_elsewhere"
  | "not_worker_session"
  | "ambiguous_target"
  | "set_not_found";

export interface ProtocolErrorDetails {
  field?: string;
  agent_id?: string;
  current_owner?: string | null;
  current_turn_id?: number;
  room_state?: RoomState;
  to_agent_id?: string;
  request_id?: string;
  liaison_agent_id?: string | null;
  reserved_for?: string | null;
  reason?: string;
  room_id?: string;
  supplied?: number;
  required_bytes?: number;
  offset?: number;
  limit?: number;
  after_note_id?: string;
  candidates?: string[];
  receiver_id?: string;
  receiver_pid?: number;
  lost_at?: string;
  hook_reason?: string | null;
  recover_with?: string;
  open_children?: SetGoalChild[];
}

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  readonly details: ProtocolErrorDetails;

  constructor(
    code: ProtocolErrorCode,
    message: string,
    details: ProtocolErrorDetails = {}
  ) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.details = details;
  }

  toJSON(): Record<string, unknown> {
    return {
      error: this.code,
      message: this.message,
      ...this.details
    };
  }
}

export function isProtocolError(error: unknown): error is ProtocolError {
  return error instanceof ProtocolError;
}

export function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  if (error.code === "ERR_SQLITE_ERROR" && "errcode" in error && typeof error.errcode === "number") {
    // node:sqlite reports numeric SQLite codes. The low byte is the primary code.
    const primary = error.errcode & 0xff;
    return primary === 5 || primary === 6; // SQLITE_BUSY or SQLITE_LOCKED
  }
  return typeof error.code === "string" && /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(error.code);
}
