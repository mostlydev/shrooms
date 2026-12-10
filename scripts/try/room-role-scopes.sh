#!/usr/bin/env bash
# Seed room and exact-session role rows in a scratch room.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "Run in a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2; exit 1
fi
node --input-type=module - <<'JS'
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const { room_id } = service.joinPath({ agent_id: "codex:live", context_path: process.env.TRY_ROOM });
  service.joinPath({ agent_id: "claude:live", context_path: process.env.TRY_ROOM });
  service.setRoomRoles({ room_id, agent_id: "human:fixture", notify: () => ({ to_agent_ids: [], body: "" }), changes: [
    { subject: "harness:codex", roles: ["implementer", "tester"] },
    { subject: "agent:codex:gone", roles: ["reviewer"] }
  ] });
} finally { service.close(); }
JS
cat <<'TEXT'
Open /roles. Room rows come first, and a gone codex override is visible.
Press s to expose exact live sessions. Room edits persist across relaunch.
Select the gone row. Space must do nothing except explain how to clear it.
Press r then Esc, discard, and reopen: the gone row must still be present.
Press r then Enter: only the gone row disappears. The room assignment remains.
Outside the editor, tt roles --json lists stale_assignments before the clear.
TEXT
