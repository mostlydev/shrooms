#!/usr/bin/env bash
# Rehearse rooms keeper list, chat /keeper list and the /keeper set picker
# with one live and one unreachable keeper inbox, without touching live rooms,
# real HOME, a server, launchd or a browser.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The keeper-picker scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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
ROOMS="$TRY_WORK/bin/rooms"
"$TT" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null
mkdir -p "$TRY_WORK/workspaces/docs"
git -C "$TRY_WORK/workspaces/docs" init --quiet

# A keeper inbox is live while its exact process runs. try-live is bound to
# this sleep, which ends by itself after two hours; try-stale is bound to the
# seeding node process, which exits, so it is unreachable once chat opens.
nohup sleep 7200 >/dev/null 2>&1 &
echo $! > "$TRY_WORK/keeper-live.pid"

TRY_LIVE_PID="$(cat "$TRY_WORK/keeper-live.pid")" node --input-type=module - <<'JS'
import fs from "node:fs";
import path from "node:path";
import { hostname } from "node:os";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { createSystemProcessInspector, getCurrentProcessStartedAt } = await import(dist + "process-utils.js");
const livePid = Number(process.env.TRY_LIVE_PID);
const liveStart = createSystemProcessInspector().inspect(livePid)?.startTime;
if (!liveStart) throw new Error(`Could not read the start time of the stand-in keeper process ${livePid}.`);
const caller = (alias, pid, startedAt) => ({ alias, agent_id: `codex:${alias}`, endpoint: {
  transport: "codex_queue", address: alias, host_id: hostname(), harness_session_id: `harness:${alias}`,
  pid, process_started_at: startedAt, secret: null
} });
const operator = "human:try-operator";
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const room = service.openRoom({ context_path: fs.realpathSync(process.env.TRY_ROOM) });
  service.registerKeeper(caller("try-live", livePid, liveStart));
  service.registerKeeper(caller("try-stale", process.pid, getCurrentProcessStartedAt()));
  service.setRoomKeeper({ room_id: room.room_id, agent_id: operator, alias: "try-live" });
  // try-stale holds a saved set's approval, so the list shows a set too.
  const docs = fs.realpathSync(path.join(process.env.TRY_WORK, "workspaces", "docs"));
  service.saveRoomSet({ name: "try-set", members: [{ canonical_path: docs }] });
  service.setSetKeeper({ set_name: "try-set", agent_id: operator, alias: "try-stale" });
} finally {
  service.close();
}
JS

echo "== rooms keeper list"
"$ROOMS" keeper list --text
echo

cat <<TEXT
What to look for:
  - rooms keeper list (above) and /keeper list in chat print exactly:
      try-live · codex:try-live · codex/codex_queue · live · no ack yet · keeps room
      try-stale · codex:try-stale · codex/codex_queue · UNREACHABLE · no ack yet · set try-set
      Unreachable: try-stale. To remove a stale inbox, run rooms keeper unregister <alias> from the operator shell.
  - /keeper set in chat opens a picker below a blank row, with the current keeper selected:
      Keeper inboxes · 2 registered
      › try-live · current keeper · live · codex
          codex:try-live · codex_queue · no ack yet
          keeps room
        try-stale · UNREACHABLE · codex
      ↑↓ choose · Enter set for this room · u remove unreachable · Esc cancel
    try-live is in the codex color with "live" in green; the try-stale row is dimmed.
  - ↓ then u: the last two rows read "Unregister try-stale?" and "y unregisters · any other key keeps it".
    Any key but y leaves "Kept try-stale." in the footer; y shows "Unregistered try-stale." and the row disappears.
  - u on try-live says "try-live is live; only an unreachable inbox can be removed here."
  - Enter opens the impact preview (source -> destination, unreachable note, and any pending/in-flight keeper deliveries).
    Only pressing y while the complete preview is visible designates the selected inbox; /keeper then shows it.
    Esc cancels without changing anything. On a clipped/short panel (e.g. 40x10), the picker asks to resize and refuses y until resized tall enough to show the full preview.
  - Below 60 columns the title is "Keepers · 2", rows drop the harness, the footer reads
    "↑↓ · Enter set · u remove · Esc", and the blank row above the picker stays.
Fail if:
  - a live room or keeper from outside $TRY_WORK appears, the unreachable row has no UNREACHABLE text,
    the picker has no blank row above it, or y unregisters a live inbox.
The stand-in for try-live is a sleep (pid $(cat "$TRY_WORK/keeper-live.pid")) that ends by itself in two hours;
kill it sooner with: kill $(cat "$TRY_WORK/keeper-live.pid")
TEXT
