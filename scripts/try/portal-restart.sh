#!/usr/bin/env bash
# Starts a throwaway portal, puts a different build stamp on disk, restarts the
# portal through its own action and checks that the port, the session token and
# the terminal all carry on. By default the check speaks the page's protocol;
# PORTAL_RESTART_BROWSER=1 does it with a real page in headless Chrome instead.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] || [ "$TRY_ROOM" != "$TRY_WORK/room" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi

node "$TRY_CLONE/scripts/try/portal-restart-check.mjs"
