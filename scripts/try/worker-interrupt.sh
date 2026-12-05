#!/usr/bin/env bash
# Verify live headless worker interrupt in chat with a scratch fake-ACP daemon (no real harness).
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

READY_FILE="$TRY_WORK/daemon-ready"
DAEMON_LOG="$TRY_WORK/daemon-harness.log"
cat > "$TRY_WORK/daemon.mjs" <<'JS'
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dist = path.join(process.env.TRY_CLONE, "dist");
const fixturePath = path.join(process.env.TRY_CLONE, "tests/fixtures/antigravity-acp.cjs");
const { AntigravityAdapter } = await import(pathToFileURL(path.join(dist, "server/adapters/antigravity.js")).href);
const { prepareServerRoot } = await import(pathToFileURL(path.join(dist, "server/root.js")).href);
const { runServer, serverPaths } = await import(pathToFileURL(path.join(dist, "server/run.js")).href);
const { ServerStore } = await import(pathToFileURL(path.join(dist, "server/state.js")).href);
const { TalkingStickService } = await import(pathToFileURL(path.join(dist, "service.js")).href);

const dataDir = process.env.TALKING_STICK_DATA_DIR;
const cwd = fs.realpathSync(process.env.TRY_ROOM);
const fakeHome = path.join(process.env.TRY_WORK, "fake-agy-home");
const settings = path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json");
fs.mkdirSync(path.dirname(settings), { recursive: true });
fs.writeFileSync(settings, '{ auth: { type: "oauth-personal" } }\n');

const hostId = os.hostname();
const service = new TalkingStickService({ dataDir, hostId });
const { room_id: roomId } = service.openRoom({ context_path: cwd });

const root = prepareServerRoot(dataDir);
const paths = serverPaths(root.dir);
const store = new ServerStore(paths.database);
store.addWorker({
  worker_id: "try-agy",
  harness: "antigravity",
  cwd,
  permissions: { harness: "antigravity", mode: "default" },
  env: [
    { name: "HOME", from: "literal", value: fakeHome },
    { name: "AGY_EXECUTABLE", from: "literal", value: process.execPath },
    { name: "FIXTURE_TRACE", from: "literal", value: path.join(process.env.TRY_WORK, "acp-trace.jsonl") }
  ]
}, "human:fixture-operator", new Date().toISOString());
store.close();

let capturedHandle = null;
const baseAdapter = new AntigravityAdapter({
  command: process.execPath,
  argsPrefix: [fixturePath],
  startTimeoutMs: 5_000,
  requestTimeoutMs: 5_000
});
const adapter = {
  harness: "antigravity",
  capabilities: () => baseAdapter.capabilities(),
  async start(spec, generation, onSpawn, signal) {
    const handle = await baseAdapter.start(spec, generation, onSpawn, signal);
    const session = handle.sessionId();
    if (session) {
      const harnessSessionId = `harness:${session}`;
      service.joinPath({
        context_path: cwd,
        agent_id: "agy:try-agy",
        process_metadata: {
          host_id: hostId, pid: handle.pid, process_started_at: handle.processStartedAt,
          session_kind: "harness_cli", harness_name: "antigravity", harness_session_id: harnessSessionId,
          harness_host_id: hostId, harness_pid: handle.pid, harness_process_started_at: handle.processStartedAt
        }
      });
      if (spec.server_env?.TT_SERVER_ENDPOINT && spec.server_env?.TT_SERVER_TOKEN) {
        service.registerNativeWakeEndpoint({
          agent_id: "agy:try-agy", room_id: roomId, transport: "server",
          address: spec.server_env.TT_SERVER_ENDPOINT, secret: spec.server_env.TT_SERVER_TOKEN,
          harness_session_id: harnessSessionId, host_id: hostId
        });
      }
    }
    capturedHandle = handle;
    return handle;
  }
};

const controller = new AbortController();
const watchPid = Number(process.env.FIXTURE_WATCH_PID);
const tryWork = process.env.TRY_WORK;
const watchParent = setInterval(() => {
  if (tryWork && !fs.existsSync(tryWork)) {
    controller.abort();
    return;
  }
  if (Number.isInteger(watchPid) && watchPid > 1) {
    try { process.kill(watchPid, 0); } catch { controller.abort(); }
  }
}, 250);
watchParent.unref();
const maxLifetime = setTimeout(() => controller.abort(), 15 * 60_000);
maxLifetime.unref();

const running = runServer({
  dataDir,
  adapters: { antigravity: adapter },
  signal: controller.signal,
  tickIntervalMs: 30_000,
  log: (line) => console.error(line),
  service,
  tmpRoot: path.join(process.env.TRY_WORK, "sock")
});

const deadline = Date.now() + 8_000;
while (!capturedHandle && Date.now() < deadline) {
  await new Promise(resolve => setTimeout(resolve, 25));
}
if (!capturedHandle) {
  controller.abort();
  await running;
  process.exit(1);
}
// Wait for any startup settling, then put try-agy into a live busy turn ("wait").
await new Promise(resolve => setTimeout(resolve, 250));
await capturedHandle.submit({ input_id: "try-busy-1", text: "wait", mode: "start_turn" });
await new Promise(resolve => setTimeout(resolve, 150));
fs.writeFileSync(process.env.READY_FILE, "ready\n");

await running;
service.close();
JS

# Prefer explicit TRY_PR_PID exported by scripts/try-pr (which survives `exec tt chat`
# and exits as soon as chat or `--no-chat` try-pr exits). When invoked from an older
# scripts/try-pr that does not export TRY_PR_PID, a forked subshell shares byte-identical
# argv with its try-pr parent ($GPID), whereas a non-forking subshell makes $PPID itself
# try-pr (distinct from any outer `sh -c '... try-pr ...; exec zsh'` wrapper).
if [ -n "${TRY_PR_PID:-}" ]; then
  WATCH_PID="$TRY_PR_PID"
else
  WATCH_PID="$PPID"
  GPID="$(ps -o ppid= -p "$PPID" 2>/dev/null | tr -d ' ' || true)"
  if [ -n "$GPID" ] && [ "$GPID" -gt 1 ] 2>/dev/null; then
    PCMD="$(ps -o args= -p "$PPID" 2>/dev/null || true)"
    GCMD="$(ps -o args= -p "$GPID" 2>/dev/null || true)"
    if [ -n "$PCMD" ] && [ "$PCMD" = "$GCMD" ]; then
      WATCH_PID="$GPID"
    fi
  fi
fi
FIXTURE_WATCH_PID="$WATCH_PID" READY_FILE="$READY_FILE" node "$TRY_WORK/daemon.mjs" </dev/null >"$DAEMON_LOG" 2>&1 &

for _ in $(seq 1 80); do
  [ -f "$READY_FILE" ] && break
  sleep 0.1
done
if [ ! -f "$READY_FILE" ]; then
  echo "Scratch fake-ACP daemon did not become ready." >&2
  cat "$DAEMON_LOG" >&2 || true
  exit 1
fi

"$TRY_WORK/bin/tt" server status --text
if [ "${TRY_WORKER_STEER:-}" = "1" ]; then
  cat <<'TEXT'
In chat:
  1. Enter /who. Expect try-agy working (model · turn ...).
  2. Enter /worker steer try-agy --interrupt switch focus. Expect "Steer accepted by try-agy (after interrupt, generation #1)."
     Expect one room steer event naming "switch focus", and no worker restart.
  3. Enter /who again. Expect try-agy ready, with no steer waiting. Then /quit.
Fail if the receipt stays queued, an extra generation starts, the room event is absent, or the scratch daemon outlives chat.
This uses a scratch fake-ACP daemon only.
TEXT
  exit 0
fi
cat <<'TEXT'
In chat:
  1. Enter /who. Expect try-agy working (model · turn ...) and the hint naming /worker interrupt <worker> [reason].
  2. Enter /worker interrupt try-agy switching task. Expect:
       - "Interrupted try-agy (generation #1, session preserved)."
       - Room event naming who interrupted try-agy with "switching task".
  3. Enter /who again. Expect try-agy is now ready (not working), still generation #1 (no restart).
Fail if /worker interrupt does not settle via poke, restarts try-agy, omits the room event, or leaves try-agy working.
This uses a scratch fake-ACP fixture daemon that exits when chat closes; no real harness or live server is touched.
TEXT
