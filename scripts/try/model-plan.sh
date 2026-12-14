#!/usr/bin/env bash
# Exercise fleet preview and journal confirmation on synthetic worker records only.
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
const at = new Date().toISOString();
const store = new ServerStore(paths.database);
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  service.openRoom({ context_path: cwd });
  for (const worker_id of ["try-active", "try-busy", "try-held"]) {
    store.addWorker({ worker_id, harness: "codex", cwd, env: [],
      permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" } }, "human:fixture", at);
    store.recordGeneration({ worker_id, generation: 1, pid: null, pgid: null, process_started_at: null,
      session_id: worker_id + "-session", started_at: at, state: worker_id === "try-busy" ? "busy" : "idle" });
    store.updateGeneration(worker_id, 1, { thread_model: "fixture-one", thread_model_source: "observed", thread_effort: "low" });
    store.updateWorkerModelCatalog(worker_id, { default_model: "fixture-one", fetched_at: at,
      models: [{ id: "fixture-one", label: "Fixture", efforts: ["low", "high"], default_effort: "low" }] });
    if (worker_id === "try-held") store.hold(worker_id, "protocol_error", at);
  }
  fs.writeFileSync(paths.lock, JSON.stringify({ pid, process_started_at: started, socket_path: null,
    capabilities: ["model_plans", "model_catalog_v1"] }), { flag: "wx", mode: 0o600 });
} finally { service.close(); store.close(); }
JS
cli=(node "$TRY_CLONE/dist/cli.js" server models)
args=(--harness codex --effort high)
"${cli[@]}" "${args[@]}"
id=$("${cli[@]}" "${args[@]}" --json | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).confirmation')
[[ "$id" =~ ^[a-f0-9]{64}$ ]]
"${cli[@]}" "${args[@]}" --confirm "$id"
"${cli[@]}" --result "$id"
"${cli[@]}" try-busy
echo 'Expect try-active and try-busy queued once, try-held skipped. Observed low stays low pending a real turn. No harness runs.'
