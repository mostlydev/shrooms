#!/usr/bin/env bash
set -euo pipefail
: "${TRY_CLONE:?Run with scripts/try-pr.}"
source "$TRY_CLONE/scripts/try/designated-keeper.sh"
node --input-type=module - <<'JS'
const dist = process.env.TRY_CLONE + "/dist/";
const { prepareServerRoot } = await import(dist + "server/root.js");
const { ServerStore, serverDatabasePath } = await import(dist + "server/state.js");
const root = prepareServerRoot(process.env.TALKING_STICK_DATA_DIR);
const store = new ServerStore(serverDatabasePath(root.dir));
try {
  store.addWorker({ worker_id: "fixture-worker", harness: "claude", cwd: process.env.TRY_ROOM,
    permissions: { harness: "claude", mode: "default" }, env: [] }, "human:fixture-operator", new Date().toISOString());
  store.hold("fixture-worker", "crash_loop", new Date().toISOString());
} finally { store.close(); }
JS
cat <<'TEXT'
Enter /who to see “Headless workers here (tt server)” and the held fixture-worker.
Fail if /who names the old command or any non-fixture worker appears.
TEXT
