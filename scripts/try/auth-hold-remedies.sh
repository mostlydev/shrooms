#!/usr/bin/env bash
# Exercise auth hold guidance only in the exact pinned scratch checkout.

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
printf '%s\n' 'Fixture only: no harness sign-in, worker resume, or settings change is performed.'
node node_modules/vitest/vitest.mjs run tests/chat-server.test.ts tests/held-worker-notice.test.ts tests/portal-model.test.ts tests/portal-orrery.test.ts tests/restart-survival.test.ts tests/server-cli.test.ts \
  -t 'server table.s remedy|first repair step|auth holds advise|an auth hold gives|sign-in alone does not clear|status shows held, stale'
