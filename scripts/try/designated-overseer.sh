#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The overseer scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; then
  echo "The overseer scenario needs the isolated paths from scripts/try-pr." >&2; exit 1
fi

# A short-lived stand-in serves as the native caller. Historical messages
# remain attributed after the stand-in exits and after a designation changes.
node --input-type=module - <<'JS'
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const { getCurrentProcessStartedAt } = await import(process.env.TRY_CLONE + "/dist/process-utils.js");
const { hostname } = await import("node:os");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const agent = "codex:fixture-overseer";
  const member = "human:fixture-member";
  const operator = "human:fixture-operator";
  const startedAt = getCurrentProcessStartedAt();
  const session = "harness:fixture-overseer";
  const roomId = service.joinPath({ agent_id: member, context_path: process.env.TRY_ROOM }).room_id;
  service.registerOverseer({ alias: "fixture-overseer", agent_id: agent, endpoint: {
    transport: "codex_queue", address: "fixture-overseer", host_id: hostname(),
    harness_session_id: session, pid: process.pid, process_started_at: startedAt, secret: null
  } });
  service.setRoomOverseer({ room_id: roomId, agent_id: operator, alias: "fixture-overseer" });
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
Look for “Overseer set to fixture-overseer”, “visitor” on the suggestion, and “overseer fixture-overseer” on the resolution.
Enter /who to see the designation. The fixture overseer has exited by then, so it is unverified.
Enter /overseer clear. Look for “Overseer cleared”. The footer badge should disappear and the historical resolution should keep its label.
Fail if the visitor has an overseer label, the resolution has no alias, or clearing changes the historical label.
TEXT
