#!/usr/bin/env bash
# Updates a throwaway checkout through a real portal: a copy of this tree with
# its own remote is checked, built apart from the running build and installed,
# and a real scratch rooms server is restarted onto the new build. Then a
# commit that does not compile, and a server that does not come back, each
# leave the earlier build running. The one step replaced is the service
# restart: nothing here touches launchd, so the check stops and starts the
# scratch server itself. PORTAL_UPDATE_BROWSER=1 walks the first update with a
# real page in headless Chrome instead.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] || [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi

node "$TRY_CLONE/scripts/try/portal-update-check.mjs"
