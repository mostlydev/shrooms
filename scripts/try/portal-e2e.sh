#!/usr/bin/env bash
# Real, disposable server for the G13 portal rehearsal. No seeded server rows.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

scratch=$(cd "$TRY_WORK" && pwd -P)
case "$scratch" in /tmp/shrooms-try-*|/private/tmp/shrooms-try-*) ;; *)
  echo "Expected a fresh scripts/try-pr scratch directory." >&2; exit 1 ;;
esac
if [ "$TRY_ROOM" != "$TRY_WORK/room" ] || [ "$(pwd -P)" != "$scratch/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ]; then
  echo "Expected the isolated home, rooms and server paths from scripts/try-pr." >&2
  exit 1
fi
for directory in data server room; do
  [ ! -L "$scratch/$directory" ] && [ "$(cd "$scratch/$directory" && pwd -P)" = "$scratch/$directory" ] ||
    { echo "Unsafe scratch path." >&2; exit 1; }
done
theme=${PORTAL_E2E_THEME:-orrery}
case "$theme" in orrery|lens) ;; *) echo "Choose orrery or lens." >&2; exit 1 ;; esac
mkdir -m 700 "$scratch/home" "$scratch/peer"
git -C "$scratch/peer" init --quiet
export TRY_WORK="$scratch" TRY_ROOM="$scratch/room" HOME="$scratch/home"
export TALKING_STICK_DATA_DIR="$scratch/data" TT_SERVER_STATE_DIR="$scratch/server"
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_DISABLE_KEEPER_PROMPTS=1 TT_NO_AUTO_UPDATE=1
export TT_SERVER_LONG_TOOL_MS=2000 TT_SERVER_QUEUED_INPUT_MS=2000
export TT_SERVER_SOCKET_DIR="$scratch/sockets"
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME BASH_ENV
rooms_cli="$scratch/bin/rooms"
node_bin=$(command -v node)
fake="$scratch/bin/agy"
case "$node_bin" in /*) ;; *) echo "Could not resolve absolute Node path." >&2; exit 1;; esac
{
  printf '#!/bin/sh\nset -eu\nexport PORTAL_E2E_ROOT="%s" PORTAL_E2E_CLI="%s/dist/cli.js"\n' "$scratch" "$TRY_CLONE"
  cat <<'FAKE'
case "$(pwd -P)" in
  "$PORTAL_E2E_ROOT/room") PORTAL_E2E_WORKER=alpha ;;
  "$PORTAL_E2E_ROOT/peer") PORTAL_E2E_WORKER=beta ;;
  *) echo "Fake ACP must run from a scratch room." >&2; exit 1 ;;
esac
export TT_SERVER_STATE_DIR="$PORTAL_E2E_ROOT/server"
export PORTAL_E2E_WORKER FIXTURE_TRACE="$PORTAL_E2E_ROOT/$PORTAL_E2E_WORKER-acp.log"
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1
FAKE
  printf 'exec "%s" "%s/tests/fixtures/antigravity-acp.cjs" "$@"\n' "$node_bin" "$TRY_CLONE"
} > "$fake"
chmod +x "$fake"
# Even if the worker's explicit executable were dropped, its only agy on
# PATH must be the fixture. Never inherit paths to installed harnesses.
export PATH="$scratch/bin:/usr/bin:/bin:/usr/sbin:/sbin"
[ "$(command -v agy)" = "$fake" ] || { echo "Fake ACP executable not selected." >&2; exit 1; }

server_pid=""
keeper_pid=""
portal_pid=""
cleanup() {
  local child
  for child in "$portal_pid" "$keeper_pid" "$server_pid"; do
    if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; fi
  done
  for child in "$portal_pid" "$keeper_pid" "$server_pid"; do
    if [ -n "$child" ]; then wait "$child" 2>/dev/null || true; fi
  done
}
trap cleanup EXIT
trap 'exit 0' INT TERM

"$rooms_cli" room create "$scratch/room" --name alpha --json >/dev/null
"$rooms_cli" room create "$scratch/peer" --name beta --json >/dev/null
for checkout in "$scratch/room" "$scratch/peer"; do
  git -C "$checkout" add -- .talking-stick
  git -C "$checkout" -c user.name="Portal fixture" -c user.email=fixture@example.invalid \
    -c commit.gpgsign=false -c core.hooksPath=/dev/null commit --quiet -m "Declare scratch room"
done
for worker in alpha beta; do
  cwd="$scratch/room"
  if [ "$worker" = beta ]; then cwd="$scratch/peer"; fi
  "$rooms_cli" server add "fixture-$worker" --harness agy --cwd "$cwd" --restricted \
    --env "AGY_EXECUTABLE=literal:$fake" --json >/dev/null
done
"$rooms_cli" server run >"$scratch/daemon-stdout.log" 2>&1 &
server_pid=$!
"$node_bin" "$TRY_CLONE/scripts/try/portal-e2e-keeper.mjs" >"$scratch/keeper.log" 2>&1 &
keeper_pid=$!

ready=0
for ((attempt=0; attempt<100; attempt++)); do
  if ! kill -0 "$server_pid" "$keeper_pid" 2>/dev/null; then
    echo "Scratch daemon or keeper exited. See $scratch/{daemon-stdout,keeper}.log." >&2; exit 1
  fi
  if [ -s "$scratch/alpha-acp.log" ] && [ -s "$scratch/beta-acp.log" ] && [ -f "$scratch/keeper.ready" ] && "$rooms_cli" snapshot --json | "$node_bin" -e '
    let view = ""; process.stdin.on("data", data => view += data);
    process.stdin.on("end", () => {
      const rooms = JSON.parse(view).rooms;
      process.exit(["fixture-alpha", "fixture-beta"].every(id => rooms.some(room =>
        room.agents.some(agent => agent.worker_id === id && agent.state === "idle"))) ? 0 : 1);
    });'; then ready=1; break; fi
  sleep 0.25
done
if [ "$ready" != 1 ]; then
  echo "Both fake ACP workers did not join and become idle. See scratch logs at $scratch." >&2; exit 1
fi

control="$scratch/portal-control"
cat >"$control" <<'SH'
#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
case "$root" in /tmp/shrooms-try-*|/private/tmp/shrooms-try-*) ;; *) exit 1 ;; esac
rooms() {
  env -i PATH="$root/bin:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$root/home" \
    TALKING_STICK_DATA_DIR="$root/data" TT_SERVER_STATE_DIR="$root/server" \
    TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_DISABLE_KEEPER_PROMPTS=1 TT_NO_AUTO_UPDATE=1 \
    "$root/bin/rooms" "$@"
}
case "${1:-}" in
  down) cd "$root/peer"; rooms down --timeout 70s --agent human:fixture-operator --text ;;
  up)
    # Do not call up --headless: if a daemon stopped that can install a user agent.
    (cd "$root/peer"; rooms join --agent human:fixture-operator --json >/dev/null)
    rooms server restart fixture-beta --fresh --text ;;
  restart) rooms server restart fixture-alpha --text ;;
  status) rooms server status --text ;;
  *) echo "Usage: $0 down|up|restart|status" >&2; exit 2 ;;
esac
SH
chmod +x "$control"

if [ "${PORTAL_E2E_MANAGEMENT:-0}" = 1 ]; then
  "$rooms_cli" snapshot --json | "$node_bin" -e '
    let input = "";
    process.stdin.on("data", chunk => { input += chunk; });
    process.stdin.on("end", () => {
      const { rooms, keepers } = JSON.parse(input);
      const alpha = rooms.find(room => room.name === "alpha");
      const member = alpha?.agents.find(agent => agent.worker_id === "fixture-alpha");
      const keeper = keepers.find(entry => entry.alias === "fixture-keeper");
      if (!alpha?.management_menu.some(item => item.action === "room.close" && item.args.then === "delete" && item.enabled) ||
          !member?.menu.some(item => item.action === "worker.stop" && item.enabled) ||
          !keeper?.menu.some(item => item.action === "keeper.unassign" && item.args.room_id === alpha.id)) {
        console.error("Expected Delete room, Stop and Unassign actions in the scratch snapshot.");
        process.exitCode = 1;
      } else {
        console.log("PASS scratch menu snapshot: Delete room, Stop and Unassign offered.");
      }
    });'
  if [ "${PORTAL_E2E_ARCHIVE:-0}" = 1 ]; then
    cat <<TEXT
Disposable Close room rehearsal. Two fake workers and one fake keeper.
1. Open alpha's room actions (Orrery right-click, Menu key or the sheet's ⋯).
   Close room is offered while alpha's worker is running.
2. Select Close room. Nothing happens yet: the button reads "Close alpha"
   and the line under it says fixture-alpha's member is told, then stopped,
   that work in progress is interrupted, that it stays with the room to
   start again after Restore, and that the room is archived and can be
   restored. Cancel once, then select Close room again and confirm.
3. After the 5 second notice alpha leaves the fleet without a reload and a
   line reports "Room closed". The Archived
   group includes alpha. The keeper no longer lists alpha but still keeps beta.
4. Select Restore from Archived. Alpha returns under fixture-keeper with
   nobody in it. Beta and fixture-beta were never touched. The declaration is
   still on disk at $scratch/room/.talking-stick/room.toml.
5. Open alpha's room actions again. fixture-alpha is listed, stopped, with
   Start fresh and Remove. Select Start fresh and confirm: the worker starts
   a new conversation and joins alpha again.
Fail if anything is stopped or removed before the confirming click, if beta or
its worker changes, if a file is removed, if fixture-alpha's record is gone
after Close, or if it cannot be started after Restore.
Ctrl+C stops the scratch portal, daemon and fake peers. No live state.
TEXT
  else
  cat <<TEXT
Disposable Delete room rehearsal. Two fake workers and one fake keeper.
1. Orrery: right-click alpha (or long-press on touch); keyboard: Menu or
   Shift+F10 on the orb. The menu offers Close room and Delete room while
   alpha's worker is running.
2. Select Delete room. Nothing happens yet: the button reads "Delete alpha
   and its history" and the line under it says fixture-alpha's member is
   told, then stopped and removed, that work in progress is interrupted, and
   that messages, notes, goals and blockers are deleted for good. Cancel
   once, then select Delete room again and confirm.
3. After the 5 second notice alpha disappears with no reload and a line
   reports "Room deleted". Beta, fixture-beta
   and fixture-keeper remain. Files are untouched; check that
   $scratch/room/.talking-stick/room.toml still exists.
Fail if anything is stopped or removed before the confirming click, if beta or
its worker changes, if alpha is listed under Archived, or if a file is removed.
Ctrl+C stops the scratch portal, daemon, workers and fake keeper.
TEXT
  fi
else
cat <<TEXT
REAL scratch daemon, two fake ACP agents, one local fake keeper. No model or login.
Open the portal launch file printed below in your browser within 60 seconds.

1. In alpha, send "fixture room hello" to Room. Next send "fixture member hello"
   to alpha's agy. Each send shows "Posted…" and empties the box. Expect two
   posted rows and separate "alpha echo: ..." replies on the stream, not local echo.
2. Open fixture-keeper, send "fixture keeper hello", and expect the question and
   "keeper echo: fixture keeper hello" in its private conversation, not in alpha.
   A delivery word may arrive later than the question. Leave the keeper view and
   return: the same question and reply should appear once each.
3. In alpha, send "fixture lock" to its agy. This deliberately leaves a tool open.
   Send "fixture waiting" to the same agy. Look for one waiting input with an older
   age, the running tool, and both needs. The tool/queue thresholds are 2 seconds,
   but the real daemon checks on its normal tick; allow up to 45 seconds.
   Use the portal's Restart remedy and confirm, or run:
     $control restart
   Verify the worker returns to idle, waiting drops to zero, and both needs clear.
   Expect a late "alpha echo: fixture waiting" from the resumed session. The
   interrupted "fixture lock" may count as one uncertain input, not waiting.
   No --fresh is used for the lock recovery.
4. While the portal stays open, run from another terminal:
     $control down
     $control up
   Wait for beta to leave the open-room state (down is retained as a room
   record), then return to open with its agy after up. Do not reload the page.
5. Verify keeper assignment. Open beta, choose None under Change keeper, and
   select Assign. Expect beta under No keeper in the fleet after closing the sheet.
   Orrery at desktop width: with a mouse or trackpad, press on the beta orb,
   move until the fixture-keeper ring highlights, and release over its center.
   Do not use a synthetic HTML drag. Expect beta to move onto the reachable
   fixture-keeper ring without opening the room sheet or reloading. If tracking
   requests, expect exactly one keeper.assign POST from this drag. Reopen beta
   and confirm its keeper is fixture-keeper. In Lens, which has no orbits, use
   the assignment control to restore fixture-keeper instead.
6. Optionally inspect the isolated worker states with:
     $control status

Fail if any reply is missing or duplicated, the keeper exchange enters room chat,
the waiting count/needs fail to clear on recovery, beta's lifecycle is stale,
or keeper assignment does not update the room and fleet without a reload.
Ctrl+C here stops the scratch portal, server and keeper. Never use live paths.
TEXT
fi

status=0
"$rooms_cli" portal --theme "$theme" --no-open &
portal_pid=$!
if [ "${PORTAL_E2E_MANAGEMENT:-0}" = 1 ] && [ "${PORTAL_MANAGEMENT_VERIFY:-0}" = 1 ]; then
  "$node_bin" "$TRY_CLONE/scripts/try/portal-management-check.mjs"
  exit 0
fi
if [ "${PORTAL_E2E_REOPEN:-0}" = 1 ]; then
  "$node_bin" "$TRY_CLONE/scripts/try/portal-reopen-check.mjs"
  exit 0
fi
wait "$portal_pid" || status=$?
portal_pid=""
case "$status" in 130|143) exit 0 ;; *) exit "$status" ;; esac
