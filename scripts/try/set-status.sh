#!/usr/bin/env bash
# Rehearse the live set view (`rooms status <set>`, chat /set) without touching live rooms or real HOME.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The set-status scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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

# Set "flux", in this order:
# - api:  open; claude:try-api holds the stick; one open goal and one open blocker
# - ops:  open, nobody in it; headless worker ops-claude is held (crash_loop), ops-codex is stopped
# - docs: a folder whose room is not open yet
mkdir -p "$TRY_WORK/workspaces/api" "$TRY_WORK/workspaces/ops" "$TRY_WORK/workspaces/docs"
for name in api ops docs; do git -C "$TRY_WORK/workspaces/$name" init --quiet; done

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
TT="$TRY_WORK/bin/tt"
ROOMS="$TRY_WORK/bin/rooms"

"$TT" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null

# Seed rooms, goal, blocker, workers and the set through the built service and server store.
# Nothing here starts a server, a harness or launchd.
node --input-type=module - <<'JS'
import fs from "node:fs";
import path from "node:path";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { prepareServerRoot } = await import(dist + "server/root.js");
const { ServerStore, serverDatabasePath } = await import(dist + "server/state.js");
const work = (name) => fs.realpathSync(path.join(process.env.TRY_WORK, "workspaces", name));
const at = new Date().toISOString();

const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const agent_id = "claude:try-api";
  const { room_id } = service.joinPath({ agent_id, context_path: work("api") });
  await service.waitForTurn({ agent_id, room_id, max_wait_ms: 0, auto_claim: true, allow_solo_claim: true });
  service.addGoal({ room_id, agent_id, brief: "Ship the set status view", completion_criterion: "rooms status flux shows every room" });
  service.addBlocker({ room_id, agent_id, body: "Should held workers sort first?\nEvidence: ops-claude is in crash_loop." });
  const ops = service.openRoom({ context_path: work("ops") });
  service.saveRoomSet({
    name: "flux",
    members: [
      { canonical_path: work("api"), room_id },
      { canonical_path: work("ops"), room_id: ops.room_id },
      { canonical_path: work("docs"), room_id: null }
    ]
  });
} finally {
  service.close();
}

const root = prepareServerRoot(process.env.TALKING_STICK_DATA_DIR);
const store = new ServerStore(serverDatabasePath(root.dir));
try {
  store.addWorker({ worker_id: "ops-claude", harness: "claude", cwd: work("ops"),
    permissions: { harness: "claude", mode: "default" }, env: [] }, "human:try-lead", at);
  store.hold("ops-claude", "crash_loop", at);
  store.addWorker({ worker_id: "ops-codex", harness: "codex", cwd: work("ops"),
    permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: [] }, "human:try-lead", at);
  store.setDesired("ops-codex", "stopped", "human:try-lead", at);
} finally {
  store.close();
}
JS

echo "Saved definition (rooms set show flux):"
"$ROOMS" set show flux --text
echo
echo "Live view (rooms status flux):"
"$ROOMS" status flux --text
echo

cat <<'TEXT'
What to look for:
  - rooms status flux: rooms in saved order api, ops, docs; summary "2/3 rooms open · 1 agent live · 0 workers running · 1 held · 1 open blocker".
    api shows stick claude:try-api, G1 and B1; ops shows ops-claude "held: crash_loop" with "fix: tt server resume ops-claude"
    and ops-codex "desired stopped"; docs shows "not open yet". rooms set show flux ends with "Live view: rooms status flux".
  - In tt chat, type /set: the "Set flux" panel opens with a blank row above it (also on a narrow terminal), one row per room,
    the selected row highlighted, and the held worker line in the warn color. Up/Down moves; Enter on api switches to that room.
    Open /set again, select docs and press Enter: it opens the docs room. Esc closes the panel.
Fail if:
  - Any room or worker from outside $TRY_WORK appears, rooms are out of order, a held worker has no fix command,
    rooms status creates the docs room (rooms status runs before /set: docs must still say "not open yet"),
    or there is no blank row between the chat stream and the /set panel.
TEXT
