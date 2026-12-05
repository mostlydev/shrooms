#!/usr/bin/env bash
# Verify the terminal presentation with a scratch roster, not a live worker.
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

# The scenario's parent runner remains the same PID after exec into chat.
# Only its scratch lock marks the fixture roster as running.
FIXTURE_RUNNER_PID="$PPID" node --input-type=module - <<'JS'
import fs from "node:fs";
const dist = process.env.TRY_CLONE + "/dist/";
const { createSystemProcessInspector } = await import(dist + "process-utils.js");
const { prepareServerRoot } = await import(dist + "server/root.js");
const { serverPaths } = await import(dist + "server/run.js");
const { ServerStore } = await import(dist + "server/state.js");
const pid = Number(process.env.FIXTURE_RUNNER_PID);
const started = createSystemProcessInspector().inspect(pid)?.startTime;
if (!started) throw new Error("Cannot identify the scratch runner process.");
const paths = serverPaths(prepareServerRoot(process.env.TALKING_STICK_DATA_DIR).dir);
const store = new ServerStore(paths.database);
const turnAt = new Date(Date.now() - 20_000).toISOString();
const lastAt = new Date(Date.now() - 8_000).toISOString();
const cwd = fs.realpathSync(process.env.TRY_ROOM);
try {
  for (const [id, phase] of [["try-tool", "tool"], ["try-model", "model"], ["try-idle", null]]) {
    store.addWorker({ worker_id: id, harness: "claude", cwd, env: [],
      permissions: { harness: "claude", mode: "default" } }, "human:fixture-operator", turnAt);
    store.recordGeneration({ worker_id: id, generation: 1, pid: null, pgid: null, process_started_at: null,
      session_id: null, started_at: turnAt, state: phase ? "busy" : "idle" });
    if (phase) store.updateGeneration(id, 1, { turn_phase: phase, turn_started_at: turnAt, last_model_activity_at: lastAt });
  }
} finally {
  store.close();
}
fs.writeFileSync(paths.lock, JSON.stringify({ pid, process_started_at: started, socket_path: null }), { flag: "wx", mode: 0o600 });
JS

"$TRY_WORK/bin/tt" server status --text
cat <<'TEXT'
Enter /who. Under “Headless workers here (tt server)”, expect:
  - try-tool and try-model with different phases and two distinct elapsed times
  - try-idle with neither a phase nor an elapsed time
Fail if a phase is missing or wrong, if turn age and last event age are
collapsed to one clock, or if any tool name or output is shown.
This checks the terminal presentation only. No harness or server was started.
TEXT
