#!/usr/bin/env bash
# Seed an isolated console rehearsal. No worker, service or harness is started.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
scratch=$(cd "$TRY_WORK" && pwd -P)
case "$scratch" in /tmp/shrooms-try-*|/private/tmp/shrooms-try-*) ;; *) exit 1 ;; esac
[ "${TALKING_STICK_DATA_DIR:-}" = "$TRY_WORK/data" ] &&
  [ "${TT_SERVER_STATE_DIR:-}" = "$TRY_WORK/server" ] &&
  [ "$TRY_ROOM" = "$TRY_WORK/room" ] &&
  [ "$(pwd -P)" = "$scratch/room" ] || exit 1
mkdir -m 700 "$scratch/archive-peer"
git -C "$scratch/archive-peer" init --quiet
rooms="$scratch/bin/rooms"
"$rooms" room create "$scratch/room" --name alpha --json >/dev/null
"$rooms" room create "$scratch/archive-peer" --name beta --json >/dev/null
cat <<TEXT
Two empty, declared scratch rooms. Chat opens in alpha.
1. Type /archive beta. Select Close room once: "Close beta" appears with what
   happens to the room and nothing changes. Esc cancels. Repeat and press
   Enter; the active room list no longer contains beta.
2. Type /rooms, choose beta under Archived, then use Enter or m for its actions.
   Confirm that the archive picker does not itself restore or open beta.
3. Select Restore. No confirm. Open /rooms again; beta is in the normal room list
   (toggle active/all with a if needed).
4. Type /delete beta. Select Delete room once: its history warning appears and
   nothing is removed. Esc cancels. Repeat and accept the warning; beta
   disappears and alpha stays. Its declaration remains at
   $scratch/archive-peer/.talking-stick/room.toml.
A blank row separates the menus from the chat stream. /quit ends the console.
TEXT
