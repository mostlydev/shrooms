#!/usr/bin/env bash
# Exercise the read commands against a private, synthetic worker turn.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "Expected a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] || [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi

node --input-type=module - <<'JS'
import fs from "node:fs";
const dist = process.env.TRY_CLONE + "/dist/";
const { prepareServerRoot, workerStateDirectory } = await import(dist + "server/root.js");
const { serverPaths } = await import(dist + "server/run.js");
const { ServerStore } = await import(dist + "server/state.js");
const { TurnLog, workerTurnLogPath } = await import(dist + "server/turn-log.js");
const root = prepareServerRoot(process.env.TALKING_STICK_DATA_DIR);
const store = new ServerStore(serverPaths(root.dir).database);
const cwd = fs.realpathSync(process.env.TRY_ROOM);
const at = new Date().toISOString();
try {
  store.addWorker({ worker_id: "try-watch", harness: "claude", cwd, env: [],
    permissions: { harness: "claude", mode: "default" } }, "human:fixture-operator", at);
  const log = new TurnLog(workerTurnLogPath(workerStateDirectory(root), "try-watch"), at);
  log.append("tool_started", at, { tool: "fixture-shell", text: "Read the sample" });
  log.append("tool_output", at, { text: "fixture-private-output" });
  log.append("turn_completed", at, { text: "success" });
} finally {
  store.close();
}
JS

"$TRY_WORK/bin/tt" server turn try-watch --text
watch_pid=""
trap 'if [ -n "$watch_pid" ]; then kill -TERM "$watch_pid" 2>/dev/null || true; wait "$watch_pid" 2>/dev/null || true; fi' EXIT
"$TRY_WORK/bin/tt" server watch try-watch --since 1 --text > "$TRY_WORK/watch.txt" &
watch_pid=$!
for _ in $(seq 1 30); do
  if grep -q "turn_completed" "$TRY_WORK/watch.txt"; then break; fi
  sleep .1
done
kill -TERM "$watch_pid"
wait "$watch_pid"
watch_pid=""
cat "$TRY_WORK/watch.txt"
grep -q "fixture-private-output" "$TRY_WORK/watch.txt"
if grep -q "turn_started" "$TRY_WORK/watch.txt"; then echo "Watch ignored --since 1." >&2; exit 1; fi
rm "$TRY_WORK/watch.txt"

cat <<'TEXT'
Expected above: Last tool: fixture-shell, then watch shows #2 tool_started,
#3 tool_output with fixture-private-output, and #4 turn_completed, in order.
Fail if any event is missing, out of order, or the skipped #1 event appears.
In scratch chat, /who must list try-watch and point to server turn and watch,
without showing the fixture tool or output in the /who block.
No real harness or server was started.
TEXT
