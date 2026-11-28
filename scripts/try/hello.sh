#!/usr/bin/env bash
# Scenario for scripts/try-pr: a room with one unread message, to check that
# the mock environment works. Copy this file to start a new scenario.
#
# A scenario runs in the mock room's folder with tt on PATH and every tt file
# under a throwaway data directory. TRY_ROOM, TRY_CLONE and TRY_WORK name the
# room, the built pull request and the scratch directory.
set -euo pipefail

tt join --agent human:try-visitor --json >/dev/null
tt msg send room "Hello from the try-pr scenario." --agent human:try-visitor --json >/dev/null

cat <<'TEXT'
What to look for:
  - tt chat opens on the mock room and shows one message from try-visitor.
  - /rooms lists only this room; none of your live rooms appear.
Fail if: chat does not open, or a live room shows up.
TEXT
