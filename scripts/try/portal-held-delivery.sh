#!/usr/bin/env bash
# Rehearses Orrery's held-delivery unbroken command chip and confirmed
# one-click worker.ack_reminder action in an isolated scratch profile.
# Set PORTAL_HELD_DELIVERY_BROWSER=1 (and ROOMS_TRY_CHROME if needed) to also
# check rendering and interaction in real headless Chrome.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "Use a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ -L "$TRY_ROOM" ] || [ -L "$TALKING_STICK_DATA_DIR" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi

source "$TRY_CLONE/scripts/try-server-scratch.sh"
node_bin=$(node -p process.execPath)
export TRY_WORK="$(cd "$TRY_WORK" && pwd -P)"
export TRY_ROOM="$TRY_WORK/room"
export TRY_CLONE="$(cd "$TRY_CLONE" && pwd -P)"
export TALKING_STICK_DATA_DIR="$TRY_WORK/data"
export TT_SERVER_STATE_DIR="$TRY_WORK/server"
export TT_SERVER_SOCKET_DIR="$TRY_WORK/sockets"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
export HOME="$TRY_WORK/home"
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1
mkdir -p "$HOME" "$TT_SERVER_SOCKET_DIR"

fake="$TRY_WORK/bin/agy"
{
  printf '#!/bin/sh\nset -eu\n'
  printf 'export HELD_TRY_ROOT="%s" HELD_TRY_CLI="%s/dist/cli.js"\n' "$TRY_WORK" "$TRY_CLONE"
  printf 'export TALKING_STICK_DATA_DIR="%s" TT_SERVER_STATE_DIR="%s" HOME="%s"\n' "$TALKING_STICK_DATA_DIR" "$TT_SERVER_STATE_DIR" "$HOME"
  printf 'exec "%s" "%s/scripts/try/portal-held-delivery-worker.cjs" "$@"\n' "$node_bin" "$TRY_CLONE"
} > "$fake"
chmod +x "$fake"
export PATH="$TRY_WORK/bin:$(dirname "$node_bin"):$PATH"

"$node_bin" "$TRY_CLONE/scripts/try/portal-held-delivery-check.mjs"
