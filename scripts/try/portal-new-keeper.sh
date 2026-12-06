#!/usr/bin/env bash
# Two scratch rooms and a portal whose New keeper entry opens no desktop app.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"
scratch=$(cd "$TRY_WORK" && pwd -P)
case "$scratch" in /tmp/shrooms-try-*|/private/tmp/shrooms-try-*) ;; *) exit 1 ;; esac
[ "$TRY_ROOM" = "$TRY_WORK/room" ] && [ "$(pwd -P)" = "$scratch/room" ] &&
  [ "${TALKING_STICK_DATA_DIR:-}" = "$TRY_WORK/data" ] &&
  [ "${TT_SERVER_STATE_DIR:-}" = "$TRY_WORK/server" ] || exit 1
for d in room data server bin; do
  [ ! -L "$scratch/$d" ] && [ "$(cd "$scratch/$d" && pwd -P)" = "$scratch/$d" ] || exit 1
done
theme=${PORTAL_E2E_THEME:-orrery}
case "$theme" in orrery|lens) ;; *) echo "Choose orrery or lens." >&2; exit 1 ;; esac
node_bin=$(node -p process.execPath)
clone=$(cd "$TRY_CLONE" && pwd -P)
mkdir -m 700 "$scratch/home" "$scratch/peer"
export HOME="$scratch/home" TALKING_STICK_DATA_DIR="$scratch/data" TT_SERVER_STATE_DIR="$scratch/server"
export TT_NO_AUTO_UPDATE=1 TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_DISABLE_KEEPER_PROMPTS=1
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME BASH_ENV
# The launcher never runs here. By default the portal answers as if the app had
# opened; PORTAL_KEEPER_FALLBACK=1 rehearses the line to paste instead.
unset TT_DISABLE_KEEPER_OPEN TT_KEEPER_OPEN_REHEARSAL
if [ "${PORTAL_KEEPER_FALLBACK:-}" = "1" ]; then export TT_DISABLE_KEEPER_OPEN=1; else export TT_KEEPER_OPEN_REHEARSAL=1; fi
rooms="$scratch/bin/rooms"
git -C "$scratch/peer" init --quiet
"$rooms" room create "$scratch/room" --name alpha --json >/dev/null
"$rooms" room create "$scratch/peer" --name beta --json >/dev/null
"$node_bin" --input-type=module - <<'JS'
import path from "node:path";
import { pathToFileURL } from "node:url";
const { TalkingStickService } = await import(pathToFileURL(path.join(process.env.TRY_CLONE, "dist/index.js")).href);
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  for (const dir of ["room", "peer"]) service.openRoom({ context_path: path.join(process.env.TRY_WORK, dir) });
} finally { service.close(); }
JS

# Stands in for pressing Enter in the new session: a local process registers
# the named keeper inbox, as the real session would. No app, model or account.
{
  printf '#!/bin/sh\nset -eu\n[ "$#" -eq 1 ] || { echo "Usage: press-enter <keeper-name>" >&2; exit 2; }\n'
  printf 'export TRY_WORK="%s" TRY_CLONE="%s" HOME="%s" TALKING_STICK_DATA_DIR="%s" TT_SERVER_STATE_DIR="%s"\n' \
    "$scratch" "$clone" "$HOME" "$TALKING_STICK_DATA_DIR" "$TT_SERVER_STATE_DIR"
  printf 'export PORTAL_E2E_KEEPER_ALIAS="$1" PORTAL_E2E_KEEPER_UNASSIGNED=1 TT_DISABLE_KEEPER_PROMPTS=1 TALKING_STICK_DISABLE_SKILL_SYNC=1\n'
  printf '"%s" "%s/scripts/try/portal-e2e-keeper.mjs" >>"%s/keeper.log" 2>&1 &\n' "$node_bin" "$clone" "$scratch"
  printf 'echo "$!" >>"%s/keepers.pids"\necho "Registering $1 in scratch."\n' "$scratch"
} > "$scratch/bin/press-enter"
chmod 700 "$scratch/bin/press-enter"

portal=""
cleanup() {
  if [ -f "$scratch/keepers.pids" ]; then
    while read -r child; do kill -TERM "$child" 2>/dev/null || true; done < "$scratch/keepers.pids"
  fi
  if [ -n "$portal" ]; then kill -TERM "$portal" 2>/dev/null || true; wait "$portal" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 0' INT TERM
cat <<TEXT
Open the portal launch file below. Two rooms with no keeper. No desktop app is
opened and no model or account is used.
1. Orrery: a dashed plus sits at the top left of the map. Lens: "+ New keeper"
   under Keeper. Open it. The app buttons stay off until a name is typed.
   Antigravity is listed, off, with "No keeper inbox yet".
2. Type night-keeper and choose Claude desktop. No separate confirm. The panel
   says to press Enter in the new session and shows "night-keeper · waiting to
   register". With PORTAL_KEEPER_FALLBACK=1 it shows the line to paste instead.
   The name and every app button are now locked; pressing them does nothing.
   "Start over" unlocks them without registering anything; choose Claude
   desktop again to continue.
3. Stand in for pressing Enter, in another terminal:
     "$scratch/bin/press-enter" night-keeper
   Without a reload the panel says "night-keeper registered", the keeper
   appears on the map, and "Keep:" offers alpha and beta.
4. Choose alpha. It moves to night-keeper and leaves the offer; beta stays.
5. Type night-keeper again: the buttons go off and the panel says the name is
   already registered. A name with a space is refused the same way.
Fail on an extra confirmation, a keeper shown before step 3, a reload needed
to see it, or any desktop app coming forward. Ctrl+C stops the scratch portal
and the stand-in keepers.
TEXT
"$rooms" portal --theme "$theme" --no-open &
portal=$!
rc=0
wait "$portal" || rc=$?
portal=""
case "$rc" in 130|143) exit 0 ;; *) exit "$rc" ;; esac
