#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The keeper scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "The keeper scenario needs the isolated paths from scripts/try-pr." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

# A short-lived stand-in serves as the native caller. Historical messages
# remain attributed after the stand-in exits and after a designation changes.
node --input-type=module - <<'JS'
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const { getCurrentProcessStartedAt } = await import(process.env.TRY_CLONE + "/dist/process-utils.js");
const { hostname } = await import("node:os");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const agent = "codex:fixture-keeper";
  const member = "human:fixture-member";
  const operator = "human:fixture-operator";
  const startedAt = getCurrentProcessStartedAt();
  const session = "harness:fixture-keeper";
  const roomId = service.joinPath({ agent_id: member, context_path: process.env.TRY_ROOM }).room_id;
  service.registerKeeper({ alias: "fixture-keeper", agent_id: agent, endpoint: {
    transport: "codex_queue", address: "fixture-keeper", host_id: hostname(),
    harness_session_id: session, pid: process.pid, process_started_at: startedAt, secret: null
  } });
  service.setRoomKeeper({ room_id: roomId, agent_id: operator, alias: "fixture-keeper" });
  const blocker = service.addBlocker({ room_id: roomId, agent_id: member, body: "May the fixture proceed?" });
  await service.askRoom({ room_id: roomId, agent_id: "codex:fixture-visitor",
    to: [member], body: "This is a visitor's suggestion." });
  service.sendMessage({ room_id: roomId, agent_id: agent, resolves: blocker.blocker_id,
    body: "Proceed with the fixture.", process_metadata: { harness_host_id: hostname(),
      harness_session_id: session, harness_pid: process.pid, harness_process_started_at: startedAt } });
} finally {
  service.close();
}
JS

cat <<'TEXT'
Look for “Keeper set to fixture-keeper”, “visitor” on the suggestion, and “keeper fixture-keeper” on the resolution.
Enter /who to see the designation. The fixture keeper has exited by then, so it is unverified.
Enter /keeper clear. Look for “Keeper cleared”. The footer badge should disappear and the historical resolution should keep its label.
Fail if the visitor has a keeper label, the resolution has no alias, or clearing changes the historical label.
TEXT
