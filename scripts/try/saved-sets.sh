#!/usr/bin/env bash
# Rehearse saved sets in `tt chat` /rooms without touching live rooms or real HOME.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The saved-sets scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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

# Create three workspace rooms in the scratch directory:
# - TRY_ROOM ("room"): open, active (current chat room)
# - api: open, active (member of set "flux")
# - web: unopened directory on disk (member of set "flux")
# - standalone: open, active (not in any set)
mkdir -p "$TRY_WORK/workspaces/api" "$TRY_WORK/workspaces/web" "$TRY_WORK/workspaces/standalone"
git -C "$TRY_WORK/workspaces/api" init --quiet
git -C "$TRY_WORK/workspaces/web" init --quiet
git -C "$TRY_WORK/workspaces/standalone" init --quiet

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
TT="$TRY_WORK/bin/tt"
ROOMS="$TRY_WORK/bin/rooms"

"$TT" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null
"$TT" msg send room "Opened mock room for saved-sets rehearsal." --agent human:try-lead --json >/dev/null
(
  cd "$TRY_WORK/workspaces/api"
  "$TT" join --agent claude:try-api --json >/dev/null
  "$TT" msg send room "API room is active inside set flux." --agent claude:try-api --json >/dev/null
)
(
  cd "$TRY_WORK/workspaces/standalone"
  "$TT" join --agent codex:try-standalone --json >/dev/null
)

# Save set "flux" via the service store (no real harnesses or server needed).
node --input-type=module - <<'JS'
import fs from "node:fs";
import path from "node:path";
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const roomPath = fs.realpathSync(process.env.TRY_ROOM);
  const apiPath = fs.realpathSync(path.join(process.env.TRY_WORK, "workspaces", "api"));
  const webPath = fs.realpathSync(path.join(process.env.TRY_WORK, "workspaces", "web"));
  const rooms = service.listRooms({}).rooms;
  const roomIdFor = (p) => rooms.find((r) => r.canonical_path === p)?.room_id ?? null;
  service.saveRoomSet({
    name: "flux",
    default_agents: ["claude", "codex"],
    restricted: false,
    members: [
      { canonical_path: roomPath, room_id: roomIdFor(roomPath) },
      { canonical_path: apiPath, room_id: roomIdFor(apiPath) },
      { canonical_path: webPath, room_id: roomIdFor(webPath) }
    ]
  });
} finally {
  service.close();
}
JS

echo "Saved set listing (rooms set list):"
"$ROOMS" set list
echo

cat <<'TEXT'
What to look for:
  - Type /rooms in tt chat:
    - Opens directly on the Rooms view showing "1 set" in the header and a blank separator row above the menu (including on narrow terminals).
    - Opens expanded with collapsible header "▾ set flux · 3 rooms" and members: room (* current), api (1 agent), and web (not open), plus standalone listed below.
    - Move to "set flux" and press Left or Enter: collapses to "▸ set flux · 3 rooms · ..." with rolled-up counts; press Right or Enter to expand again.
    - Select "api" and press Enter: switches chat into the api room and shows its message.
    - Open /rooms again, select "web" (not open), and press Enter: opens and switches into the web room.
    - Press Tab to switch between Rooms and Folders views; press Esc to close; type /quit to exit cleanly.
Fail if:
  - Any live room from outside $TRY_WORK appears.
  - Saved set "flux" does not appear as a collapsible header, Enter fails to open a member room, or there is no blank row between the chat stream and the /rooms menu.
TEXT
