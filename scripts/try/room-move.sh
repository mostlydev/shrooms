#!/usr/bin/env bash
# Rehearse chat navigation from a moved room to its destination.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The move rehearsal needs a scratch directory under /tmp." >&2; exit 1 ;;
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
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1

git -c user.name="Room move fixture" -c user.email=fixture@example.invalid -c commit.gpgsign=false \
  -c core.hooksPath=/dev/null commit --quiet --allow-empty -m "Shared fixture history"
git clone --quiet "$TRY_ROOM" "$TRY_WORK/moved-room"
tt join --agent claude:move-fixture --json >/dev/null
tt handoff --agent human:move-rehearsal --json >/dev/null
printf '%s\n' 'Handoff story from the source room.' | tt handoff add --stdin --agent claude:move-fixture --json >/dev/null

(
  for ((sample = 0; sample < 80; sample++)); do
    if tt room brief --json | node -e '
      const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      process.exit(data.members.some(member => member.kind === "console") ? 0 : 1);
    '; then
      tt leave --agent claude:move-fixture --json >/dev/null
      rooms move "$TRY_WORK/moved-room" --agent human:move-rehearsal --text
      exit
    fi
    sleep 0.25
  done
) </dev/null >"$TRY_WORK/room-move.log" 2>&1 &

cat <<'TEXT'
The fixture moves an isolated room when chat opens. In the source, look for “claude saved a handoff story”, “Room moved to”, and the Down footer.
Enter /rooms moved-room. Look for “Room moved from”, the /handoff hint, and “no agents to relaunch”.
Enter /handoff and look for “Handoff story from the source room.” Fail if that story is missing, either move line is absent, or a live room outside the fixture appears under /rooms.
TEXT
