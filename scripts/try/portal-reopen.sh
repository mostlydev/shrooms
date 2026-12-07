#!/usr/bin/env bash
# Take a scratch room down with the real `rooms down`, then reopen it through
# the portal's own action. Disposable daemon, fake workers and a fake keeper.
set -euo pipefail
exec env PORTAL_E2E_REOPEN=1 bash "$(dirname "$0")/portal-e2e.sh"
