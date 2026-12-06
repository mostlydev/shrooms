#!/usr/bin/env bash
# Seed an already-completed, unenrolled bootstrap in a down scratch room.
set -euo pipefail
: "${TRY_WORK:?Use scripts/try-pr.}"
: "${TRY_CLONE:?Use scripts/try-pr.}"
: "${TRY_ROOM:?Use scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "Use a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] ||
   [ -L "$TRY_ROOM" ] || [ -L "$TALKING_STICK_DATA_DIR" ] || [ -L "$TT_SERVER_STATE_DIR" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
# try-pr's mktemp path is logical (/tmp); the fake worker cross-checks
# its physical cwd, data dir and HOME against its physical scratch root.
node_bin=$(node -p process.execPath)
export TRY_WORK="$(cd "$TRY_WORK" && pwd -P)"
export TRY_ROOM="$TRY_WORK/room" TALKING_STICK_DATA_DIR="$TRY_WORK/data" TT_SERVER_STATE_DIR="$TRY_WORK/server"
export TRY_CLONE="$(cd "$TRY_CLONE" && pwd -P)"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
export HOME="$TRY_WORK/home"
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1
mkdir -p "$HOME"
export TT_SERVER_SOCKET_DIR="$TRY_WORK/sockets"
fake="$TRY_WORK/bin/agy"
{
  printf '#!/bin/sh\nset -eu\nexport PORTAL_E2E_ROOT="%s" PORTAL_E2E_CLI="%s/dist/cli.js"\n' "$TRY_WORK" "$TRY_CLONE"
  printf 'export TT_SERVER_STATE_DIR="%s/server" PORTAL_E2E_WORKER=alpha FIXTURE_TRACE="%s/agy-trace.log"\n' "$TRY_WORK" "$TRY_WORK"
  printf 'exec "%s" "%s/tests/fixtures/antigravity-acp.cjs" "$@" 2>>"%s/agy-stderr.log"\n' "$node_bin" "$TRY_CLONE" "$TRY_WORK"
} > "$fake"
chmod +x "$fake"
export PATH="$TRY_WORK/bin:/usr/bin:/bin:/usr/sbin:/sbin"

"$node_bin" --input-type=module - <<'JS'
const fs = await import("node:fs");
const path = await import("node:path");
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "service.js");
const { prepareServerRoot } = await import(dist + "server/root.js");
const { ServerStore, serverDatabasePath } = await import(dist + "server/state.js");
const dataDir = process.env.TALKING_STICK_DATA_DIR;
const cwd = process.env.TRY_ROOM;
const actor = "human:try-operator";
const service = new TalkingStickService({ dataDir });
const store = new ServerStore(serverDatabasePath(prepareServerRoot(dataDir).dir));
try {
  const { room_id } = service.openRoom({ context_path: cwd });
  const down = service.startRoomDown({ room_id, agent_id: actor, timeout_ms: 0 });
  service.prepareRoomDownStops(room_id, actor, down.attempt_id, []);
  if (service.finishRoomDown(room_id, actor, down.attempt_id).phase !== "down") throw Error("Scratch room did not go down.");
  const at = new Date().toISOString();
  const worker_id = "try-down-worker";
  const session_id = "try-down-saved-session";
  fs.writeFileSync(path.join(process.env.TRY_WORK, "alpha.session"), session_id + "\n", { mode: 0o600 });
  store.addWorker({ worker_id, cwd, harness: "antigravity",
    env: [{ name: "AGY_EXECUTABLE", from: "literal", value: path.join(process.env.TRY_WORK, "bin", "agy") }],
    permissions: { harness: "antigravity", mode: "default" } }, actor, at);
  store.recordGeneration({ worker_id, generation: 1, pid: null, process_started_at: null, pgid: null,
    session_id, state: "dead", started_at: at });
  store.claimBootstrap(worker_id, session_id, "try-bootstrap", 1, at);
  store.db.prepare("UPDATE inputs SET state = 'completed', turn_outcome = 'success' WHERE input_id = ?").run("try-bootstrap");
  store.endGeneration(worker_id, 1, at, { reason: "stopped" });
  store.hold(worker_id, "bootstrap_failed", at);
} finally {
  store.close();
  service.close();
}
JS

ROOMS="$TRY_WORK/bin/rooms"
"$ROOMS" server run > "$TRY_WORK/daemon.log" 2>&1 &
daemon_pid=$!
portal_pid=
cleanup() {
  if [ -n "$portal_pid" ]; then kill -TERM "$portal_pid" 2>/dev/null || true; fi
  kill -TERM "$daemon_pid" 2>/dev/null || true
  if [ -n "$portal_pid" ]; then wait "$portal_pid" 2>/dev/null || true; fi
  wait "$daemon_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' INT TERM
ready=0
for ((i=0; i<60; i++)); do
  if "$ROOMS" server status --json | "$node_bin" -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{process.exitCode=JSON.parse(s).daemon==="running"?0:1});'; then ready=1; break; fi
  kill -0 "$daemon_pid" 2>/dev/null || break
  sleep 0.25
done
if [ "$ready" -ne 1 ]; then cat "$TRY_WORK/daemon.log" >&2; exit 1; fi
"$ROOMS" server status --text
"$ROOMS" room list --all --text
cat <<'TEXT'
Open the private launch file printed below within 60 seconds.
- The Needs dock says "room is down, so try-down-worker cannot start." It offers "Bring room up", not Restart.
- Cancel the first confirmation. The room must stay down and the need must stay visible.
- Click again and accept. The room opens without a reload and the down-room need disappears.
- The fake ACP worker joins the room as agy. Scratch server status must show generation #2,
  idle, session try-down-saved-session. No real harness is run.
Fail if Restart is offered, cancelling changes state, confirmation fails to reopen the room, or the session changes.
The live server is not used. Stop the scenario with Ctrl+C.
TEXT
"$ROOMS" portal --theme "${DOWN_ROOM_TRY_THEME:-orrery}" --no-open &
portal_pid=$!
if wait "$portal_pid"; then exit 0; else rc=$?; fi
case "$rc" in 130|143) exit 0 ;; *) exit "$rc" ;; esac
