import type { RoomHandoffPointer } from "../room-handoff.js";
import { formatDuration } from "./chat-format.js";

export const NO_ACTIVE_ROOM_HANDOFF = "No active room handoff.";

export function formatRoomHandoffHeader(summary: RoomHandoffPointer, now = new Date()): string {
  const { active, state, story_count, requested_count, missing_count, missing_agents } = summary;
  const prefix = active ? "Room handoff" : "Archived room handoff";
  const progress = state === "open"
    ? `open · ${requested_count - missing_count}/${requested_count} stories, missing: ${missing_agents.join(", ")}`
    : `complete · ${story_count} ${story_count === 1 ? "story" : "stories"}`;
  const { messages_since, turns_since } = summary;
  const activity = `${messages_since} ${messages_since === 1 ? "message" : "messages"}, ${turns_since} ${turns_since === 1 ? "turn" : "turns"} since`;
  return `${prefix} · ${progress} · saved ${formatDuration(now, summary.created_at)} ago · ${activity}`;
}
