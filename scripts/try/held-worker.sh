#!/usr/bin/env bash
# Rehearse the held-worker line in a room's chat and brief without touching live rooms or real HOME.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The held-worker scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
TT="$TRY_WORK/bin/tt"

"$TT" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null

# Record two held workers in the scratch server's roster, then announce them the
# way the server does after a tick, three times each. Nothing here starts a
# server, a harness or launchd.
node --input-type=module - <<'JS'
import fs from "node:fs";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { heldWorkerNoticeText } = await import(dist + "server/room-bridge.js");
const { prepareServerRoot } = await import(dist + "server/root.js");
const { ServerStore, serverDatabasePath } = await import(dist + "server/state.js");
const cwd = fs.realpathSync(process.env.TRY_ROOM);
const at = new Date().toISOString();

const store = new ServerStore(serverDatabasePath(prepareServerRoot(process.env.TALKING_STICK_DATA_DIR).dir));
let holds;
try {
  store.addWorker({ worker_id: "try-claude", harness: "claude", cwd,
    permissions: { harness: "claude", mode: "default" }, env: [] }, "human:try-lead", at);
  store.hold("try-claude", "bootstrap_failed", at);
  store.addWorker({ worker_id: "try-codex", harness: "codex", cwd,
    permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: [] }, "human:try-lead", at);
  store.hold("try-codex", "wrong_auth_mode", at);
  // The same rows the server reads after a tick.
  holds = store.heldWorkers().map((worker) => ({ worker_id: worker.worker_id, generation: worker.generation,
    hold_reason: worker.hold_reason, cwd: JSON.parse(worker.spec_json).cwd }));
} finally {
  store.close();
}

const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  let announced = 0;
  for (let tick = 0; tick < 3; tick++) {
    for (const hold of holds) {
      if (service.recordWorkerHold({ ...hold, body: heldWorkerNoticeText(hold) })) announced++;
    }
  }
  console.log(`Announced ${announced} holds over 3 passes (expected 2).`);
} finally {
  service.close();
}
JS

echo "tt room brief, held-worker events only:"
"$TT" room brief --agent human:try-lead --text 2>/dev/null | grep "is held" || echo "(no held-worker line in the brief)"

cat <<'TEXT'
What to look for:
  - Above: "Announced 2 holds over 3 passes (expected 2)." and the brief showing each of these once:
      Server worker try-claude is held (bootstrap_failed, never started) in <room>. Next: tt server restart try-claude --fresh
      Server worker try-codex is held (wrong_auth_mode, never started) in <room>. Next: tt server resume try-codex
  - In tt chat the same two lines appear once each in the transcript, dim, each ending "· /who".
  - Type /who: under "Headless workers here (tt server)" both try-claude and try-codex are listed as held,
    each with the same command as its notice.
Fail if:
  - Either line appears more than once or not at all, a line has no "Next:" command,
    /who does not list both held workers, or anything from outside $TRY_WORK appears.
TEXT
