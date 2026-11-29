#!/usr/bin/env bash
# Seed an isolated shutdown rehearsal for scripts/try-pr.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The shutdown scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "The shutdown scenario needs the isolated room, data, and server paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1

# Give the reporter a branch with a commit its local tracking ref does not have.
commit() {
  git -c user.name="Room shutdown fixture" -c user.email=fixture@example.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null \
    commit --quiet --allow-empty -m "$1"
}
commit "Base commit"
git switch --quiet -c try-unpushed
git update-ref refs/remotes/fixture/try-unpushed HEAD
commit "Unpushed change"
unpushed=refs/heads/try-unpushed
test "$(git rev-list --count "refs/remotes/fixture/try-unpushed..$unpushed")" = 1

tt join --agent human:park-clean --json >/dev/null
tt join --agent human:park-unpushed --json >/dev/null

# Starting from chat membership lets the operator watch the whole transition.
(
  for ((sample = 0; sample < 80; sample++)); do
    if tt room brief --json | node -e '
      const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      process.exit(data.members.some(member => member.kind === "console") ? 0 : 1);
    '; then
      sleep 4
      rooms down --timeout 90s --agent human:shutdown-rehearsal --text &
      shutdown=$!
      for ((poll = 0; poll < 80; poll++)); do
        attempt=$(tt room brief --json | node -e '
          const { shutdown } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          if (shutdown?.phase === "closing" && shutdown.members.length === 2) console.log(shutdown.attempt_id);
        ')
        if [ -n "$attempt" ]; then
          sleep 4
          tt park --attempt "$attempt" --git-state clean --unpushed none --agent human:park-clean --json >/dev/null
          sleep 5
          tt park --attempt "$attempt" --git-state clean --unpushed "$unpushed" --agent human:park-unpushed --json >/dev/null
          wait "$shutdown"
          exit
        fi
        sleep 0.25
      done
      echo "Fixture could not find both shutdown members." >&2
      exit 1
    fi
    sleep 0.25
  done
) </dev/null >"$TRY_WORK/room-down.log" 2>&1 &

cat <<'TEXT'
The opening member list has park-clean and park-unpushed. Only the second join gets a transcript line.
The transcript keeps “Closing · 0/2 parked”, both park updates, and “Stopping · 2/2 parked”.
The footer ends at “Down · 2/2 parked · 0 stopped · 2 without a recorded process”.
Enter /who to see both park reports and unpushed refs/heads/try-unpushed. These simulated members have no processes for rooms down to stop.
Fail if a park update or the ref is missing, the footer reports fewer than two parks, or a live room appears under /rooms.
TEXT
