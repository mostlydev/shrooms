#!/usr/bin/env bash
# Rehearse the held-worker line in a room's chat and brief without touching live rooms or real HOME.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The held-worker scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
TT="$TRY_WORK/bin/tt"

"$TT" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null

# Announce two holds the way the server does after a tick, each of them three
# times. Nothing here starts a server, a harness or launchd.
node --input-type=module - <<'JS'
import fs from "node:fs";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { heldWorkerNoticeText } = await import(dist + "server/room-bridge.js");
const cwd = fs.realpathSync(process.env.TRY_ROOM);
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const holds = [
    { worker_id: "try-claude", generation: 3, hold_reason: "bootstrap_failed", cwd },
    { worker_id: "try-codex", generation: 0, hold_reason: "wrong_auth_mode", cwd }
  ];
  let announced = 0;
  for (let tick = 0; tick < 3; tick++) {
    for (const hold of holds) {
      if (service.recordWorkerHold({ ...hold, body: heldWorkerNoticeText(hold) })) announced++;
    }
  }
  console.log(`Announced ${announced} holds over 3 passes (expected 2).`);
} finally {
  service.close();
}
JS

echo "tt room brief, held-worker events only:"
"$TT" room brief --agent human:try-lead --text 2>/dev/null | grep "is held" || echo "(no held-worker line in the brief)"

cat <<'TEXT'
What to look for:
  - Above: "Announced 2 holds over 3 passes (expected 2)." and the brief showing each of these once:
      Server worker try-claude is held (bootstrap_failed, generation 3) in <room>. Next: tt server restart try-claude --fresh
      Server worker try-codex is held (wrong_auth_mode, never started) in <room>. Next: tt server resume try-codex
  - In tt chat the same two lines appear once each in the transcript, dim, each ending "· /who".
    Type /who to see where held workers are listed.
Fail if:
  - Either line appears more than once or not at all, a line has no "Next:" command,
    or anything from outside $TRY_WORK appears.
TEXT
