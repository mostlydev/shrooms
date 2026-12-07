#!/usr/bin/env bash
# A scratch rooms server, two scratch rooms and a portal, to try New keeper >
# Start: a keeper the server runs, its Remote Control link, and Rename, Restart
# and Remove keeper from the keeper's menu.
#
# Start in the portal runs a real headless Claude Code session on your own
# Claude login. It uses a few turns of tokens and leaves one Remote Control
# entry named "keeper <name>" in Claude's session list for each keeper you
# start, which you can archive afterwards. Rooms data, server state, sockets
# and the keepers folder are all scratch. No desktop app is opened. Run it
# with --no-chat from your own terminal, not from an agent session.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
scratch=$(cd "$TRY_WORK" && pwd -P)
case "$scratch" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The portal-keeper-start scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] || [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi
theme=${PORTAL_E2E_THEME:-orrery}
case "$theme" in orrery|lens) ;; *) echo "Choose orrery or lens." >&2; exit 1 ;; esac
source "$TRY_CLONE/scripts/try-server-scratch.sh"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
export TT_SERVER_SOCKET_DIR="$TRY_WORK/sock" TT_KEEPERS_DIR="$TRY_WORK/keepers"
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1 TT_DISABLE_SERVER_UPGRADE=1
# The desktop route answers as if the app had opened; no app comes forward.
unset TT_DISABLE_KEEPER_OPEN
export TT_KEEPER_OPEN_REHEARSAL=1
mkdir -p "$TRY_WORK/peer"
# The server refuses a socket folder other users can reach, whatever the umask.
mkdir -p -m 700 "$TT_SERVER_SOCKET_DIR"
chmod 700 "$TT_SERVER_SOCKET_DIR"

ROOMS="$TRY_WORK/bin/rooms"
daemon=""
portal=""
server_keepers() {
  "$ROOMS" keeper list --json 2>/dev/null | node -e '
    let text = ""; process.stdin.on("data", d => text += d).on("end", () => {
      let listed; try { listed = JSON.parse(text); } catch { return; }
      const names = [...(listed.keepers || []).filter(k => k.server_run), ...(listed.starting || [])].map(k => k.alias);
      for (const name of new Set(names)) console.log(name);
    });' || true
}
cleanup() {
  trap - EXIT INT TERM
  if [ -n "$portal" ]; then kill -TERM "$portal" 2>/dev/null || true; wait "$portal" 2>/dev/null || true; fi
  if [ -n "$daemon" ] && kill -0 "$daemon" 2>/dev/null; then
    # Stop every keeper this run started, and wait for the server to forget them, before the server goes.
    for name in $(server_keepers); do "$ROOMS" keeper stop "$name" --text >/dev/null 2>&1 || true; done
    for _ in $(seq 1 120); do [ -z "$(server_keepers)" ] && break; sleep 1; done
    left="$(server_keepers)"
    kill -TERM "$daemon" 2>/dev/null || true
    for _ in $(seq 1 40); do kill -0 "$daemon" 2>/dev/null || break; sleep 0.5; done
    if [ -n "$left" ]; then echo "Still listed when the scratch server stopped: $left. Check: pgrep -fl \"$TRY_WORK\"" >&2; fi
  fi
}
trap cleanup EXIT
trap 'exit 0' INT TERM

git -C "$TRY_WORK/peer" init --quiet
"$ROOMS" room create "$TRY_ROOM" --name alpha --json >/dev/null
"$ROOMS" room create "$TRY_WORK/peer" --name beta --json >/dev/null

"$ROOMS" server run >> "$TRY_WORK/server.log" 2>&1 &
daemon=$!
up=""
for _ in $(seq 1 60); do
  if "$ROOMS" server status --json 2>/dev/null | grep -q '"daemon": *"running"'; then up=1; break; fi
  sleep 0.5
done
[ -n "$up" ] || { echo "FAIL: the scratch server did not start; see $TRY_WORK/server.log" >&2; exit 1; }

cat <<TEXT
Open the portal launch file below. Two rooms with no keeper, and a scratch
rooms server. Starting a keeper uses your Claude login and a few turns of
tokens. No desktop app is opened.
1. Orrery: the dashed plus at the top left of the map. Lens: "+ New keeper"
   under Keeper. Open it. "Start" comes first, with a "Full access" box that
   is not ticked; "Or open in a desktop app:" and the apps follow. Every
   button stays off until a name is typed.
2. Type try-keeper-1 and press Start. No separate confirm. The panel says it
   is starting on the server and lists "try-keeper-1 · not registered yet".
3. Within about a minute, without a reload, the panel says "try-keeper-1
   registered", the keeper appears, and "Keep:" offers alpha and beta. Choose
   alpha; it moves to try-keeper-1.
4. Open the keeper (click its name). Under the name: "claude", a grey dot
   with a ring around it, a small lock, "Open in Claude" and a "⋯" menu. No
   line of words; hovering the dot says "server-run, idle, restricted,
   Remote Control on". The link opens the session named "keeper
   try-keeper-1" in a new tab; the same entry is in Claude's session list on
   your phone.
5. The "⋯" menu has Unassign alpha, Rename, Restart and Remove keeper.
   Choose Rename. The menu closes and the keeper's name is a field. Type
   try-keeper-1-renamed and press Enter; no confirm. Without a reload the
   ring and the sheet show try-keeper-1-renamed, alpha stays on its ring and
   the same "Open in Claude" link is there. Within about ten seconds the
   entry in Claude's session list reads "keeper try-keeper-1-renamed" (reload
   that tab). Rename again and press Escape: the name is unchanged.
   Rename it back to try-keeper-1 the same way.
6. Restart asks first; within about a minute the dot changes while it
   restarts, then returns to grey with the same link.
7. Remove keeper asks once: "Stop and remove try-keeper-1", with "alpha
   moves to No keeper. Its session ends. It stays in Claude's session list
   until you archive it there." Confirm. Within about a minute the keeper
   leaves the map, its sheet closes, and alpha is on the No keeper ring.
8. Stop the scratch server from another terminal to see the other state:
     kill $daemon
   After a reload, Start is off and says the rooms server is not running;
   the desktop apps still work.
Fail on an extra confirmation for Start, a keeper shown as registered before
it is, a reload needed in steps 2 to 7, a rename that restarts the keeper or
loses its room or link, a dot that still names an old title a minute after a
rename, a link that is not https, any desktop app coming forward, or a claude
process for this scenario left running after Ctrl+C (pgrep -fl "$TRY_WORK"). Ctrl+C stops the portal, any keeper still
running and the scratch server. Archive the "keeper try-keeper-…" entries in
Claude's session list when you have looked.
TEXT
"$ROOMS" portal --theme "$theme" --no-open &
portal=$!
rc=0
wait "$portal" || rc=$?
portal=""
case "$rc" in 130|143) exit 0 ;; *) exit "$rc" ;; esac
