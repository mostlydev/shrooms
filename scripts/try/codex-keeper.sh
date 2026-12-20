#!/usr/bin/env bash
# scripts/try-pr <PR>@<SHA> codex-keeper --no-chat
set -euo pipefail
: "${TRY_WORK:?Run via scripts/try-pr}" "${TRY_CLONE:?}" "${TRY_ROOM:?}"
[[ $(uname -s) == Darwin ]] || { echo "Requires macOS keeper isolation." >&2; exit 1; }
[[ "$TRY_ROOM" == "$TRY_WORK/room" && "$TALKING_STICK_DATA_DIR" == "$TRY_WORK/data" ]]
case "$(cd "$TRY_WORK" && pwd -P)" in /tmp/*|/private/tmp/*) ;; *) exit 1 ;; esac
cd "$TRY_CLONE"
mkdir -m 700 "$TRY_WORK/keeper-home"
echo "Scratch server, real portal HTTP, simulated Codex replies. No login or live account."
env -i HOME="$TRY_WORK/keeper-home" PATH="$PATH" TMPDIR="$TRY_WORK" \
  node node_modules/vitest/vitest.mjs run tests/portal-server.test.ts --maxWorkers=1 -t "G26 scratch" --reporter=verbose
echo "PASS: start held for private setup, portal chat both ways, same-thread server restart without prompt, second chat, stop."
