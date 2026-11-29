#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The handoff scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Use the isolated paths from scripts/try-pr." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

node --input-type=module - <<'JS'
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const service = new TalkingStickService({
  dataDir: process.env.TALKING_STICK_DATA_DIR,
  now: () => new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
});
try {
  const agent_id = "claude:fixture-reviewer";
  const context_path = process.env.TRY_ROOM;
  const { room_id } = service.joinPath({ agent_id, context_path });
  service.joinPath({ agent_id: "codex:fixture-builder", context_path });
  const snapshot = service.startRoomHandoff(room_id, "human:fixture-operator");
  service.addRoomHandoffStory(room_id, agent_id, "The API checks passed before the break.", snapshot.snapshot_id);
  service.sendMessage({ room_id, agent_id, body: "The test results are ready." });
  service.sendMessage({ room_id, agent_id, body: "The review is still pending." });
  await service.waitForTurn({ room_id, agent_id, max_wait_ms: 0 });
} finally {
  service.close();
}
JS

cat <<'TEXT'
On join, look for the room handoff pointer with “open”, “1/2 stories”, “saved 2d ago” and “2 messages, 1 turn since”.
Type /handoff. Look for the same status, the missing author codex:fixture-builder and the story “The API checks passed before the break.”
Type /handoff clear, then /handoff. Look for “Cleared the active room handoff.” followed by “No active room handoff.”
Fail if the old handoff is missing on join, its story cannot be read, or it remains current after clearing. /quit exits.
TEXT
