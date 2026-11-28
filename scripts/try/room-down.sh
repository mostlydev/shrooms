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
   [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; then
  echo "The shutdown scenario needs the isolated room, data, and supervisor paths from scripts/try-pr." >&2
  exit 1
fi
unset TT_ROOM TT_SUPERVISOR_ENDPOINT TT_SUPERVISOR_TOKEN TT_SUPERVISOR_WORKER_ID TT_SUPERVISOR_SESSION_ID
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

park_when_asked() {
  local agent=$1 ref=$2 pause=$3 event attempt
  for _ in 1 2 3; do
    event=$(tt wait --park --timeout 25s --agent "$agent" --json)
    if printf '%s' "$event" | node -e '
      const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      process.exit(data.events?.some(event => event.event_type === "down_requested") ? 0 : 1);
    '; then
      attempt=$(tt room brief --json | node -e '
        const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        if (!data.shutdown?.attempt_id) process.exit(1);
        console.log(data.shutdown.attempt_id);
      ')
      sleep "$pause"
      tt park --attempt "$attempt" --git-state clean --unpushed "$ref" --agent "$agent" --json
      return
    fi
    # The first wait can receive another member's join. Any other result ends
    # the fixture, including a timeout when the launcher runs with --no-chat.
    if ! printf '%s' "$event" | node -e '
      const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      process.exit(data.events?.some(event => event.event_type === "join") ? 0 : 1);
    '; then
      return
    fi
  done
}

park_when_asked human:park-clean none 2 </dev/null >"$TRY_WORK/park-clean.log" 2>&1 &
park_when_asked human:park-unpushed "$unpushed" 6 </dev/null >"$TRY_WORK/park-unpushed.log" 2>&1 &

# Starting from chat membership lets the operator watch the whole transition.
(
  for ((sample = 0; sample < 80; sample++)); do
    if tt room brief --json | node -e '
      const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      process.exit(data.members.some(member => member.kind === "console") ? 0 : 1);
    '; then
      sleep 1
      rooms down --timeout 15s --agent human:shutdown-rehearsal --text
      exit
    fi
    sleep 0.25
  done
) </dev/null >"$TRY_WORK/room-down.log" 2>&1 &

cat <<'TEXT'
The fixture runs rooms down as soon as chat opens. Watch Closing go from 0/2 to 1/2 parked, then Down.
Enter /who after Down. Both members should be parked and one should show unpushed refs/heads/try-unpushed.
Fail if a park is missing, the unpushed ref is absent, or a live room appears under /rooms.
TEXT
