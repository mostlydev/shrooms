#!/usr/bin/env bash
# Exercise role defaults with isolated Antigravity session markers, not a real harness.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "Run in a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2; exit 1
fi
mkdir -p "$TRY_WORK/role-home"
export HOME="$TRY_WORK/role-home"
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
tt() { "$TRY_WORK/bin/tt" "$@"; }
as_agy() { local session="$1"; shift; ANTIGRAVITY_AGENT=1 ANTIGRAVITY_CONVERSATION_ID="$session" "$TRY_WORK/bin/tt" "$@"; }

tt roles default agy architect --text
first=$(as_agy fixture-first join --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).agent_id')
tt roles --text
as_agy fixture-first instructions show --text | grep -F "You ($first): architect"
tt roles set "$first" none --text
as_agy fixture-first instructions show --text | grep -F "You ($first): no assigned role"
tt join --text >/dev/null
tt goal add "Retain this scratch room" --done-when "The replacement inherits the harness role" --text >/dev/null
tt leave --text >/dev/null
as_agy fixture-first leave --json >/dev/null

second=$(as_agy fixture-replacement join --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).agent_id')
test "$first" != "$second"
tt roles --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0)); if (!r.assignments.some(a => a.subject === "agent:" + process.argv[1])) process.exit(1)' "$first"
as_agy fixture-replacement instructions show --text | grep -F "You ($second): architect"
tt roles set antigravity reviewer --text
as_agy fixture-replacement instructions show --text | grep -F "You ($second): reviewer"
tt roles set agy clear --text
as_agy fixture-replacement instructions show --text | grep -F "You ($second): architect"
tt roles default antigravity clear --text
as_agy fixture-replacement instructions show --text | grep -F "You ($second): no assigned role"
as_agy fixture-replacement leave --json >/dev/null
echo "PASS: new Antigravity sessions inherit their harness role; exact session overrides do not follow them."
