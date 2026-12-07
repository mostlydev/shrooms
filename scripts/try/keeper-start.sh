#!/usr/bin/env bash
# Rehearse `rooms keeper start` end to end against a scratch rooms server:
# start, register, a notice delivered, a killed keeper process and a server
# restart that both keep the same Remote Control entry, then stop.
#
# This scenario starts a real headless Claude Code session on your own Claude
# login. It uses a few turns of tokens and leaves one Remote Control entry
# named "keeper try-keeper-<n>" in Claude's session list, which you can
# archive afterwards. Rooms data, server state, sockets and the keepers folder
# are all scratch. Run it with --no-chat from your own terminal, not from an
# agent session.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The keeper-start scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] || [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
export TT_SERVER_SOCKET_DIR="$TRY_WORK/sock" TT_KEEPERS_DIR="$TRY_WORK/keepers"
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1 TT_DISABLE_SERVER_UPGRADE=1
# The server refuses a socket folder other users can reach, whatever the umask.
mkdir -p -m 700 "$TT_SERVER_SOCKET_DIR"
chmod 700 "$TT_SERVER_SOCKET_DIR"

ROOMS="$TRY_WORK/bin/rooms"
alias="try-keeper-$$"
daemon=""
fail() { echo "FAIL: $1" >&2; exit 1; }
stop_daemon() {
  [ -n "$daemon" ] || return 0
  kill -TERM "$daemon" 2>/dev/null || true
  for _ in $(seq 1 40); do kill -0 "$daemon" 2>/dev/null || break; sleep 0.5; done
  daemon=""
}
trap stop_daemon EXIT
start_daemon() {
  "$ROOMS" server run >> "$TRY_WORK/server.log" 2>&1 &
  daemon=$!
  for _ in $(seq 1 60); do
    "$ROOMS" server status --json 2>/dev/null | grep -q '"daemon": *"running"' && return 0
    sleep 0.5
  done
  fail "the scratch server did not start; see $TRY_WORK/server.log"
}
# field <js expression over k, the listed keeper> -> prints its value, or nothing while the keeper is not listed
field() {
  "$ROOMS" keeper list --json | ALIAS="$alias" EXPR="$1" node -e '
    let text = ""; process.stdin.on("data", d => text += d).on("end", () => {
      const listed = JSON.parse(text);
      const k = listed.keepers.find(k => k.alias === process.env.ALIAS);
      if (!k) return;
      const value = new Function("k", "return " + process.env.EXPR)(k);
      if (value !== undefined && value !== null && value !== false) console.log(value);
    });'
}
# wait_for <seconds> <what> <js expression>
wait_for() {
  local limit="$1" what="$2" expr="$3" value
  for _ in $(seq 1 "$limit"); do
    value="$(field "$expr")"
    if [ -n "$value" ]; then echo "$value"; return 0; fi
    sleep 1
  done
  "$ROOMS" keeper list --text >&2 || true
  "$ROOMS" server status --text >&2 || true
  fail "$what did not happen within ${limit}s"
}

start_daemon
if ! out="$("$ROOMS" keeper start "$alias" --text 2>&1)"; then
  case "$out" in
    *"not inside an agent session"*) echo "Agent session: starting was refused, as it should be. Run this from your own terminal."; exit 0 ;;
    *) fail "rooms keeper start said: $out" ;;
  esac
fi
echo "$out"
if again="$("$ROOMS" keeper start "$alias" --text 2>&1)"; then
  case "$again" in *"already running on the server"*) ;; *) fail "a second start said: $again" ;; esac
else
  fail "a second start was refused: $again"
fi

wait_for 180 "registration" 'k.reachable && k.server_run' >/dev/null
echo "Registered and reachable."
link="$(wait_for 60 "Remote Control" 'k.server && k.server.remote === "on" && k.server.remote_url')"
echo "Remote Control is on: ${link%/*}/<id>"
wait_for 120 "the registration turn ending" 'k.server && k.server.state === "idle"' >/dev/null

"$ROOMS" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null
"$ROOMS" keeper set "$alias" --json >/dev/null
echo "Scenario blocker: nothing to decide, no reply is needed." | "$ROOMS" blocker add --agent human:try-lead --stdin --json >/dev/null
wait_for 180 "the keeper acknowledging a notice" 'k.last_acknowledged_at' >/dev/null
echo "A blocker notice was delivered and acknowledged."
wait_for 180 "the notice turn ending" 'k.server && k.server.state === "idle"' >/dev/null

# A keeper whose process dies is started again in the same session and registers again.
worker_pid() {
  "$ROOMS" server status --json | WORKER="keeper-$alias" node -e '
    let text = ""; process.stdin.on("data", d => text += d).on("end", () => {
      const worker = (JSON.parse(text).workers || []).find(w => w.worker_id === process.env.WORKER);
      const run = worker && worker.generation;
      if (run && run.pid && !run.ended_at && worker.desired === "running" && !worker.hold_reason) console.log(run.pid);
    });'
}
before="$(worker_pid)"
[ -n "$before" ] || fail "the server reports no process for the keeper"
kill -KILL "$before"
now=""
for _ in $(seq 1 240); do
  now="$(worker_pid)"
  if [ -n "$now" ] && [ "$now" != "$before" ] && [ -n "$(field 'k.reachable && k.server && k.server.state === "idle" && k.server.remote !== "pending"')" ]; then break; fi
  now=""
  sleep 1
done
[ -n "$now" ] || { "$ROOMS" server status --text >&2 || true; fail "the killed keeper was not started and registered again within 240s"; }
[ "$(field 'k.server.remote === "on" && k.server.remote_url')" = "$link" ] || fail "the Remote Control entry changed after the keeper's process was killed"
echo "Killed process replaced: same session, registered again, same Remote Control entry."

stop_daemon
start_daemon
echo "Server restarted."
wait_for 240 "registration after the restart" 'k.reachable && k.server && k.server.state === "idle" && k.server.remote !== "pending"' >/dev/null
after="$(field 'k.server.remote === "on" && k.server.remote_url')"
[ "$after" = "$link" ] || fail "the Remote Control entry changed across the restart"
echo "Same session, registered again, same Remote Control entry."

"$ROOMS" keeper stop "$alias" --text
for _ in $(seq 1 120); do
  left="$("$ROOMS" keeper list --json | node -e 'let t = ""; process.stdin.on("data", d => t += d).on("end", () => { const l = JSON.parse(t); console.log(l.keepers.length + (l.starting ? l.starting.length : 0)); })')"
  [ "$left" = "0" ] && break
  sleep 1
done
[ "$left" = "0" ] || fail "the keeper was still listed two minutes after stop"
"$ROOMS" server status --json | grep -q "keeper-$alias" && fail "the server still has a record of the keeper"
[ -z "$("$ROOMS" keeper show --json | node -e 'let t = ""; process.stdin.on("data", d => t += d).on("end", () => { const k = JSON.parse(t).keeper; if (k) console.log(k.alias); })')" ] ||
  fail "the room still names the stopped keeper"
stop_daemon

cat <<TEXT
PASS keeper-start: started, registered, notice acknowledged, same Remote Control entry after a killed process and a server restart, stopped and forgotten.
On your phone or claude.ai: an entry named "keeper $alias" is in Claude's session list. Archive it when you have looked.
Fail if: any step above printed FAIL, or a claude process for this scenario is still running (pgrep -fl "$TRY_WORK").
TEXT
