#!/usr/bin/env bash
# Exercise Orrery tonal controls, segmented composer, room actions menu and SVG icons in the pinned scratch checkout.

set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"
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
mkdir -p "$TRY_WORK/home" "$TRY_WORK/tmp"
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
export HOME="$TRY_WORK/home" TMPDIR="$TRY_WORK/tmp"
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1
cd "$TRY_CLONE"
printf '%s\n' 'Migration-free fixture check: no live portal or server state is touched.'
node node_modules/vitest/vitest.mjs run tests/portal-orrery.test.ts \
  -t 'Orrery controls use theme-derived tokens|a room with a keeper shows a way to message it privately|the orbit plus and sheet open the same invite picker|the keeper plus starts a keeper by name|state text reaches 4\.5:1|strict content policy'
printf '%s\n' 'Visual check: inspect Start room, New keeper, room ⋯ menu and composer at 1x/2x (dark and light) against the agreed Orrery control spec.'
