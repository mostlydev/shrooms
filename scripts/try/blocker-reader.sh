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
  service.addBlocker({ room_id, agent_id, body: "Second question.\nCheck the follow-up evidence." });
} finally {
  service.close();
}
JS

cat <<'TEXT'
In a terminal at least 24 rows tall, type /blockers. Look for “Blockers · ↑↓ move · Enter resolve” and a blank row above the picker.
The selected B1 body appears below the list without pressing Enter. Page Down to “Decision: ship the scratch build?”
Select B2 with Down to read “Check the follow-up evidence.” Use Up, then Enter to draft a B1 resolution. Type “Ship the scratch build.” and press Enter to send it.
In a short terminal, Enter opens the reader, Esc returns to the list, and r drafts an answer.
Fail if the full question is unreachable, selection does not change the preview, or opening a draft sends a response.
TEXT
