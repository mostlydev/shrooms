#!/usr/bin/env bash
# Rehearse held, stale and folder-missing workers in tt server status, chat /who and /set without touching live rooms or real HOME.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The stale-workers scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
TT="$TRY_WORK/bin/tt"
ROOMS="$TRY_WORK/bin/rooms"

# A folder with no room at all, for a held worker whose room is missing.
mkdir -p "$TRY_WORK/elsewhere"
git -C "$TRY_WORK/elsewhere" init --quiet

"$TT" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null

# Seed the saved set and the scratch server's worker rows. Nothing here starts a
# server, a harness, launchd or a browser, and nothing keeps running afterwards.
node --input-type=module - <<'JS'
import fs from "node:fs";
import path from "node:path";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { prepareServerRoot } = await import(dist + "server/root.js");
const { ServerStore, serverDatabasePath } = await import(dist + "server/state.js");
const room = fs.realpathSync(process.env.TRY_ROOM);
const elsewhere = fs.realpathSync(path.join(process.env.TRY_WORK, "elsewhere"));
const gone = path.join(room, "gone");
const at = new Date().toISOString();

const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const { room_id } = service.peekRoomForPath({ context_path: room }).room;
  service.saveRoomSet({ name: "stale", members: [
    { canonical_path: room, room_id },
    { canonical_path: elsewhere, room_id: null }
  ] });
} finally {
  service.close();
}

const store = new ServerStore(serverDatabasePath(prepareServerRoot(process.env.TALKING_STICK_DATA_DIR).dir));
const add = (id, cwd) => store.addWorker({ worker_id: id, harness: "claude", cwd,
  permissions: { harness: "claude", mode: "default" }, env: [] }, "human:try-lead", at);
try {
  // Held before two server startups, as reconcileStartup counts them.
  add("try-boots", room);
  store.hold("try-boots", "crash_loop", at);
  store.countHeldStartup();
  store.countHeldStartup();
  // Healthy and running: the only worker every running total counts.
  add("try-ok", room);
  store.recordGeneration({ worker_id: "try-ok", generation: 1, pid: 999999, process_started_at: "scratch",
    pgid: 999999, session_id: "scratch-session", state: "idle", started_at: at });
  // Held, nothing else.
  add("try-held", room);
  store.hold("try-held", "auth_required", at);
  // Held for auth, then its folder disappears: the auth hold is kept.
  fs.mkdirSync(gone, { recursive: true });
  add("try-gone", gone);
  store.hold("try-gone", "auth_required", at);
  fs.rmSync(gone, { recursive: true });
  // Held in a folder no open room covers.
  add("try-roomless", elsewhere);
  store.hold("try-roomless", "resume_failed", at);
} finally {
  store.close();
}
JS

echo "tt server status:"
"$TT" server status --text
echo
echo "rooms status stale (the same view chat /set shows):"
"$ROOMS" status stale --text
echo

cat <<'TEXT'
What to look for:
  - tt server status starts with "Workers: 1 running · 4 held · 3 stale · 1 folder missing", then:
      try-boots  claude  running (held: crash_loop)  never started · stale: held across 2 restarts
        next: tt server resume try-boots; or remove it: tt server stop try-boots, then tt server remove try-boots
      try-gone  claude  running (held: auth_required)  never started · folder missing · stale
        next: restore the folder, then tt server resume try-gone; or remove it: tt server stop try-gone, then tt server remove try-gone
      try-held  claude  running (held: auth_required)  never started
      try-ok  claude  running  #1 idle
      try-roomless  claude  running (held: resume_failed)  never started · stale: no open room
        next: tt server restart try-roomless --fresh; or remove it: tt server stop try-roomless, then tt server remove try-roomless
  - rooms status stale: "1 worker running · 4 held · 3 stale · 1 folder missing" in the summary; try-gone shows
    "held: auth_required · folder missing · stale: folder missing" with its "fix:" line, try-roomless (under elsewhere)
    "stale: no open room".
  - In tt chat, type /who. Under "Headless workers here (tt server)":
      try-boots (claude) · held: crash_loop · not joined · stale: held across 2 restarts → tt server resume try-boots; or remove it: ...
      try-gone (claude) · held: auth_required · not joined · folder missing · stale: folder missing → restore the folder, then tt server resume try-gone; or remove it: ...
      try-held (claude) · held: auth_required · not joined → tt server resume try-held
      try-ok (claude) · server not running · not joined → tt server run
    (try-roomless works in another folder with no open room, so it is not listed here.)
  - Type /set and pick "stale": the header reads "Set stale · ... · 1 worker running · 4 held · 3 stale · 1 folder missing ...",
    the room row shows its held, stale and folder-missing counts, and each held line keeps its original hold, for example
    "! try-gone (claude) held: auth_required · folder missing → restore the folder, then tt server resume try-gone; ...".
  - /rooms counts "1 headless" for this room, with held, stale and folder missing counted apart.
Fail if:
  - Any running total counts a held or folder-missing worker, try-gone shows folder_missing instead of auth_required,
    a stale worker offers only removal, or anything from outside $TRY_WORK appears.
TEXT
