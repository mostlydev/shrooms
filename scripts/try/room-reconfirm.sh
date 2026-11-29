#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The reconfirmation scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Use the isolated paths from scripts/try-pr." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

tt() { "$TRY_WORK/bin/tt" "$@" --text; }
author=(--agent human:fixture-writer)
reader=(--agent human:fixture-reader)
tt join "${author[@]}" >/dev/null
tt goal add "Check the build" --done-when "A clean checkout builds" "${author[@]}" >/dev/null
tt goal add "Review the notes" --done-when "The steps match the build" "${author[@]}" >/dev/null
tt blocker add "Is a clean build machine available?" --goal G1 "${author[@]}" >/dev/null
tt leave "${author[@]}" >/dev/null

echo "Forgotten room: the first join marks G1, G2 and B1 for reconfirmation."
tt join "${reader[@]}"
echo "Repeat join: expect no Open line and no extra restart."
tt join "${reader[@]}"
tt goal confirm G1 G2 "${reader[@]}"
tt blocker confirm B1 "${reader[@]}"
echo "Another member returns while the reader is live: no item is flagged."
tt join "${author[@]}"
tt leave "${author[@]}" >/dev/null
tt join "${author[@]}"
tt leave "${author[@]}" >/dev/null
tt leave "${reader[@]}" >/dev/null

tt down --timeout 0s "${reader[@]}" >/dev/null
# rooms up reopens a down room before checking launch availability. With an
# empty home and no harness executables, the isolated room opens without a worker.
node_bin=$(node -p process.execPath)
mkdir -p "$TRY_WORK/reconfirm-home"
if env -i HOME="$TRY_WORK/reconfirm-home" PATH="/usr/bin:/bin" \
    TALKING_STICK_DATA_DIR="$TRY_WORK/data" TT_SERVER_STATE_DIR="$TRY_WORK/server" \
    TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1 \
    "$node_bin" "$TRY_CLONE/dist/cli.js" up --headless --agents opencode "${reader[@]}" --text; then
  echo "FAIL: the isolated up unexpectedly started a worker." >&2
  exit 1
fi
echo "After rooms up, expect G1, G2 and B1 to need reconfirmation again."
tt goal list
tt blocker list
"$TRY_WORK/bin/tt" events --target any --json | node --input-type=module -e '
  let input = ""; for await (const chunk of process.stdin) input += chunk;
  const events = JSON.parse(input).events;
  const restarts = events.filter(event => ["room_resumed", "room_reopened"].includes(event.event_type));
  if (restarts.map(event => event.event_type).join(",") !== "room_resumed,room_reopened") {
    throw new Error("Expected exactly one resume followed by one reopen.");
  }
  console.log("Restart events: room_resumed, room_reopened.");
'

cat <<'TEXT'
In chat, look for “3 to reconfirm” in the footer and “(reconfirm)” on both goals in /goals.
Open /blockers. The B1 row says “(reconfirm)” and the header shows “c confirm”.
Press c. B1 stays open with its flag cleared and the footer drops to “2 to reconfirm”.
Press Esc and type /goals confirm G1 G2. Expect “Reconfirmed G1, G2.” The footer count disappears.
Fail if a repeat join creates a restart, the footer fails to count down, or confirmation closes an item.
Type /quit to exit, then remove the printed scratch path.
TEXT
