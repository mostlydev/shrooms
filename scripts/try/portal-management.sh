#!/usr/bin/env bash
# Reuse the disposable daemon, fake ACP workers and fake keeper setup.
set -euo pipefail
exec env PORTAL_E2E_MANAGEMENT=1 bash "$(dirname "$0")/portal-e2e.sh"
