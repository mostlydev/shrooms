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
tt goal close G2 done "Notes match the build." "${author[@]}" >/dev/null
tt blocker add "Is a clean build machine available?" --goal G1 "${author[@]}" >/dev/null
tt leave "${author[@]}" >/dev/null

echo "First resume: only B1 needs review. Goals stay open/done respectively."
tt join "${reader[@]}"
tt blocker confirm all "${reader[@]}" | grep -F "Reconfirmed B1."
tt goal confirm all "${reader[@]}" | grep -F "No listed items need reconfirmation."
tt blocker add "Is the new test runner available?" "${reader[@]}" >/dev/null
tt leave "${reader[@]}" >/dev/null

echo "Second resume: B1 stays open without a flag and only B2 needs review."
tt join "${reader[@]}"
"$TRY_WORK/bin/tt" goal list --all --json | node -e '
  const {goals}=JSON.parse(require("node:fs").readFileSync(0));
  if(goals.length!==2 || goals[0].status!=="open" || goals[1].status!=="done" || goals.some(g=>g.needs_reconfirm)) process.exit(1);
'
"$TRY_WORK/bin/tt" blocker list --json | node -e '
  const {blockers}=JSON.parse(require("node:fs").readFileSync(0));
  if(blockers.length!==2 || blockers[0].needs_reconfirm || !blockers[1].needs_reconfirm || blockers.some(b=>b.closed_at)) process.exit(1);
'
tt leave "${reader[@]}" >/dev/null

cat <<'TEXT'
In chat, look for two historical notices ending “Review 1 open blocker in /blockers.”
The chat join does not print a third notice about B2. In /goals all, G1 is open and
G2 stays done, neither flagged. In /blockers, B1 is open without the flag and
only B2 needs reconfirmation. Press Esc if a panel is open, then enter
/blockers confirm all. Expect “Reconfirmed B2.” B2 stays open.
Fail if chat repeats the same review notice, flags goals, or closes a blocker.
Type /quit to exit, then remove the printed scratch path.
TEXT
