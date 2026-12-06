#!/usr/bin/env bash
# Show independent tool, wait and uncertain clocks using only throwaway state.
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

FIXTURE_RUNNER_PID="${TRY_PR_PID:-$PPID}" node --input-type=module - <<'JS'
import fs from "node:fs";
const dist = process.env.TRY_CLONE + "/dist/";
const { createSystemProcessInspector } = await import(dist + "process-utils.js");
const { prepareServerRoot } = await import(dist + "server/root.js");
const { serverPaths } = await import(dist + "server/run.js");
const { ServerStore } = await import(dist + "server/state.js");
const { TalkingStickService } = await import(dist + "service.js");
const pid = Number(process.env.FIXTURE_RUNNER_PID);
const started = createSystemProcessInspector().inspect(pid)?.startTime;
if (!started) throw new Error("Cannot identify the scratch runner process.");
const paths = serverPaths(prepareServerRoot(process.env.TALKING_STICK_DATA_DIR).dir);
const cwd = fs.realpathSync(process.env.TRY_ROOM);
const now = Date.now();
const at = minutes => new Date(now - minutes * 60_000).toISOString();
const store = new ServerStore(paths.database);
const room = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  room.openRoom({ context_path: cwd });
  store.addWorker({ worker_id: "try-tool", harness: "antigravity", cwd, env: [],
    permissions: { harness: "antigravity", mode: "default" } }, "human:fixture-operator", at(70));
  store.recordGeneration({ worker_id: "try-tool", generation: 1, pid: null, pgid: null, process_started_at: null,
    session_id: null, started_at: at(70), state: "busy" });
  store.updateGeneration("try-tool", 1, { turn_phase: "tool", turn_started_at: at(60), tool_started_at: at(48),
    last_model_activity_at: at(1), last_progress_at: at(48), tool_notice_ms: 1_800_000, queue_notice_ms: 900_000 });
  for (const [input_id, age] of [["one", 41], ["two", 36], ["three", 28], ["uncertain", 55]]) {
    store.journalInput({ input_id, worker_id: "try-tool", generation: 1, mode: "start_turn",
      source: "tt_envelope", created_at: at(age) });
  }
  store.updateInput("uncertain", "try-tool", 1, "uncertain", at(2));

  // A second worker with equally old tool and waiting clocks, but recent real progress,
  // stays visible in status and /who without creating overdue attention needs.
  store.addWorker({ worker_id: "try-active", harness: "claude", cwd, env: [],
    permissions: { harness: "claude", mode: "default" } }, "human:fixture-operator", at(70));
  store.recordGeneration({ worker_id: "try-active", generation: 1, pid: null, pgid: null, process_started_at: null,
    session_id: null, started_at: at(70), state: "busy" });
  store.updateGeneration("try-active", 1, { turn_phase: "tool", turn_started_at: at(60), tool_started_at: at(48),
    last_model_activity_at: at(1), last_progress_at: at(2), tool_notice_ms: 1_800_000, queue_notice_ms: 900_000 });
  store.journalInput({ input_id: "active-one", worker_id: "try-active", generation: 1, mode: "start_turn",
    source: "tt_envelope", created_at: at(20) });
} finally {
  room.close();
  store.close();
}
fs.writeFileSync(paths.lock, JSON.stringify({ pid, process_started_at: started, socket_path: null }), { flag: "wx", mode: 0o600 });
JS

"$TRY_WORK/bin/tt" server status --text
SNAPSHOT_JSON="$("$TRY_WORK/bin/tt" snapshot --json)" node --input-type=module - <<'JS'
const snap = JSON.parse(process.env.SNAPSHOT_JSON ?? "");
const needs = Array.isArray(snap.needs) ? snap.needs : [];
const pairs = needs.map(n => `${n.kind}:${n.subject_id}`).sort();
const expected = ["long_tool:try-tool", "queued_input:try-tool"];
if (JSON.stringify(pairs) !== JSON.stringify(expected)) {
  console.error("Unexpected snapshot needs:", JSON.stringify(pairs));
  process.exit(1);
}
console.log("PASS worker-attention snapshot: 2 needs for try-tool (long_tool, queued_input), 0 for try-active.");
JS
cat <<'TEXT'
Expected above and in chat /who:
- try-tool (silent 48m, recent heartbeat 1m ago): tool 48m, 3 waiting with
  oldest 41m, and 1 uncertain separately.
- try-active (progressing 2m ago): tool 48m and 1 waiting with oldest 20m.
Times may advance. /snapshot lists two attention needs for try-tool (long_tool
and queued_input) and zero attention needs for try-active.
Fail if uncertain input is included in waiting, any clock is absent, try-active
triggers an attention need, try-tool lacks either need, or either worker is
described as held or restarting. No real server or harness started.
TEXT
