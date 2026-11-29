#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The workflow scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Use the isolated paths from scripts/try-pr." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

tt() { "$TRY_WORK/bin/tt" "$@" --agent human:workflow-reader --text; }
release() {
  tt release --status "Checked the open-work reminder." --next-action "See the fixture steps."
}

echo 'Empty room: one join line and no Open: reminder.'
tt join

echo 'Missing completion criterion: the command should fail with a one-line usage hint.'
if tt goal add "Check build"; then
  echo "FAIL: accepted a goal without --done-when." >&2
  exit 1
fi
tt goal add "Check build" --done-when "A clean checkout builds" >/dev/null
tt goal list

echo 'Unlinked blocker: expect a single --goal suggestion.'
tt blocker add "Can we use a clean build machine?"
tt blocker add "Can we run the build steps?" --goal G1

echo 'Changed state: expect Open: G1 · B1 (yours), B2 (yours), then no reminder on the second join.'
tt join
tt join

echo 'Take after withdrawing B1: expect Open: G1 · B2 (yours), then no reminder on join.'
tt blocker withdraw B1 "A machine is available" >/dev/null
trap 'release >/dev/null 2>&1 || true' EXIT
tt take --reason "Verify the reminder in the scratch room"
release >/dev/null
trap - EXIT
tt join

node --input-type=module - <<'JS'
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  service.saveRoomSet({ name: "sample", members: [{ canonical_path: process.env.TRY_ROOM, room_id: null }] });
} finally {
  service.close();
}
JS
tt goal add "Check the room set" --done-when "Room goals are checked" --set sample >/dev/null
tt goal show SG1
echo 'The list and show lines should start with Room goal G1 and Set goal SG1, respectively.'
