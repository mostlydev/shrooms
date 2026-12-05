#!/usr/bin/env bash
# Reuse the same real scratch daemon and fake ACP process as worker-interrupt.
set -euo pipefail
: "${TRY_CLONE:?Run with scripts/try-pr.}"
export TRY_WORKER_STEER=1
exec bash "$TRY_CLONE/scripts/try/worker-interrupt.sh"
