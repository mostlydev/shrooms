#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The blocker scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const agent_id = "claude:fixture-reviewer";
  const { room_id } = service.joinPath({ agent_id, context_path: process.env.TRY_ROOM });
  const body = [
    "The build passed. Read all the evidence before answering.",
    "",
    ...Array.from({ length: 26 }, (_, i) => `Evidence paragraph ${i + 1}: the scratch fixture is ready for review.`),
    "",
    "Decision: ship the scratch build?"
  ].join("\n");
  service.addBlocker({ room_id, agent_id, body });
} finally {
  service.close();
}
JS

cat <<'TEXT'
Type /blockers. Look for “Blockers · Enter read” and a blank row above the picker.
Press Enter to read B1. The body wraps to fit. Use Page Down until “Decision: ship the scratch build?” appears.
Press Esc to return to the list. Open B1 again, press r, then type “Ship the scratch build.” and press Enter.
B1 should close. Fail if the full question is unreachable, the first Enter opens a draft, or a live room appears.
TEXT
