#!/usr/bin/env bash
# Two empty scratch rooms, one real scratch daemon and only a fake ACP executable.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"
scratch=$(cd "$TRY_WORK" && pwd -P)
case "$scratch" in /tmp/shrooms-try-*|/private/tmp/shrooms-try-*) ;; *) exit 1 ;; esac
[ "$TRY_ROOM" = "$TRY_WORK/room" ] && [ "$(pwd -P)" = "$scratch/room" ] &&
  [ "${TALKING_STICK_DATA_DIR:-}" = "$TRY_WORK/data" ] &&
  [ "${TT_SERVER_STATE_DIR:-}" = "$TRY_WORK/server" ] || exit 1
for d in room data server bin; do
  [ ! -L "$scratch/$d" ] && [ "$(cd "$scratch/$d" && pwd -P)" = "$scratch/$d" ] || exit 1
done
theme=${PORTAL_E2E_THEME:-orrery}
case "$theme" in orrery|lens) ;; *) echo "Choose orrery or lens." >&2; exit 1 ;; esac
node_bin=$(node -p process.execPath)
clone=$(cd "$TRY_CLONE" && pwd -P)
mkdir -m 700 "$scratch/home" "$scratch/peer"
export HOME="$scratch/home" TALKING_STICK_DATA_DIR="$scratch/data" TT_SERVER_STATE_DIR="$scratch/server"
export TT_SERVER_SOCKET_DIR="$scratch/sockets" TT_NO_AUTO_UPDATE=1 TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_DISABLE_KEEPER_PROMPTS=1
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME AGY_EXECUTABLE OPENCODE_EXECUTABLE BASH_ENV
export PATH="$scratch/bin:/usr/bin:/bin:/usr/sbin:/sbin"
skill="$HOME/.gemini/config/skills/rooms"
mkdir -p "$skill"
cp "$clone/skills/rooms/SKILL.md" "$skill/"
{
  printf '#!/bin/sh\nset -eu\nexport PORTAL_E2E_ROOT="%s" PORTAL_E2E_CLI="%s/dist/cli.js"\n' "$scratch" "$clone"
  cat <<'FAKE'
case "$(pwd -P)" in
  "$PORTAL_E2E_ROOT/room") PORTAL_E2E_WORKER=alpha ;;
  "$PORTAL_E2E_ROOT/peer") PORTAL_E2E_WORKER=beta ;;
  *) exit 1 ;;
esac
[ "$HOME" = "$PORTAL_E2E_ROOT/home" ] || exit 1
export TT_SERVER_STATE_DIR="$PORTAL_E2E_ROOT/server"
export PORTAL_E2E_WORKER FIXTURE_TRACE="$PORTAL_E2E_ROOT/$PORTAL_E2E_WORKER-acp.log"
FAKE
  printf 'exec "%s" "%s/tests/fixtures/antigravity-acp.cjs" "$@"\n' "$node_bin" "$clone"
} > "$scratch/bin/agy"
chmod 700 "$scratch/bin/agy"
rooms="$scratch/bin/rooms"
git -C "$scratch/peer" init --quiet
"$rooms" room create "$scratch/room" --name alpha --json >/dev/null
"$rooms" room create "$scratch/peer" --name beta --json >/dev/null
daemon=""
portal=""
cleanup() {
  for child in "$portal" "$daemon"; do
    if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
  done
}
trap cleanup EXIT
trap 'exit 0' INT TERM
"$rooms" server run >"$scratch/daemon.log" 2>&1 &
daemon=$!
for ((i=0; i<80; i++)); do
  kill -0 "$daemon" 2>/dev/null || { echo "Scratch daemon exited; see daemon.log." >&2; exit 1; }
  if "$rooms" server status --json | "$node_bin" -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.exit(JSON.parse(s).daemon==="running"?0:1));'; then break; fi
  sleep 0.15
done
[ "$i" -lt 80 ] || { echo "Scratch daemon did not start." >&2; exit 1; }
cat <<TEXT
Open the portal launch file below. Two empty rooms, no model/account calls.
1. Open alpha. Orrery: open the dashed orbit plus (sheet button on narrow
   layouts). Lens: use the Add: line under Here, with the checkbox adjacent
   to its label at the left. Both themes say Restricted whether checked or
   not. It starts unchecked (full access); the helper explains the mode.
2. Click agy once. No separate confirm. The panel reports the invite, then agy
   joins live without any reload. Its choice becomes disabled: Seat occupied.
3. Open beta, turn on Restricted before picking agy, and verify the same live
   join. Other harnesses stay disabled with reasons and never start.
4. To verify access modes in scratch, use the command below. In workers,
   alpha has unrestricted: true and beta does not.
   HOME="$HOME" TALKING_STICK_DATA_DIR="$TALKING_STICK_DATA_DIR" TT_SERVER_STATE_DIR="$TT_SERVER_STATE_DIR" "$rooms" server status --json
Fail on an extra confirmation, a duplicate seat, a missing live join or a
wrong permission mode. Ctrl+C stops the scratch server and both fake workers.
TEXT
"$rooms" portal --theme "$theme" --no-open &
portal=$!
rc=0
wait "$portal" || rc=$?
portal=""
case "$rc" in 130|143) exit 0 ;; *) exit "$rc" ;; esac
