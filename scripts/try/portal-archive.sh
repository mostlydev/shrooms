#!/usr/bin/env bash
# Real, disposable server and fake peers for the archive/restore browser rehearsal.
set -euo pipefail
exec env PORTAL_E2E_MANAGEMENT=1 PORTAL_E2E_ARCHIVE=1 bash "$(dirname "$0")/portal-e2e.sh"
