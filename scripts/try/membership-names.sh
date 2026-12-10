#!/usr/bin/env bash
# Seed a kick and a different session loss in a scratch room.

set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "Run in a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2; exit 1
fi
node --input-type=module - <<'JS'
const { hostname } = await import("node:os");
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const host_id = hostname();
  const join = (session, pid) => service.joinPath({
    agent_id: "claude:" + session, context_path: process.env.TRY_ROOM,
    process_metadata: { session_kind: "harness_cli", host_id, pid, process_started_at: "fixture",
      harness_name: "claude", harness_session_id: "harness:" + session, harness_host_id: host_id,
      harness_pid: pid, harness_process_started_at: "fixture" }
  });
  const { room_id } = join("0b9e74c4", 600);
  service.joinPath({ agent_id: "human:fixture", context_path: process.env.TRY_ROOM });
  const kick = service.kickMember({ room_id, agent_id: "human:fixture",
    target_agent_id: "claude:0b9e74c4", force: true });
  if (kick.status !== "kicked") throw new Error("Could not seed a kick.");
  const end = (sessionId, pid) => service.recordSessionLifecycle({
    harness: "claude", sessionId, pid, processStartedAt: "fixture", event: "SessionEnd"
  });
  join("1457c008", 601);
  if (end("0b9e74c4", 600) !== 0 || end("1457c008", 601) !== 1) {
    throw new Error("Fixture failed to distinguish the kicked session from the lost session.");
  }
} finally { service.close(); }
JS
cat <<'TEXT'
At 100 columns, look for "claude:0b9e74c4 was removed by" and
"claude:1457c008 lost its membership" in the visible transcript.
In /who only the second session is recoverably lost. Its short roster
name still works because the kicked session is not a current recipient.
Fail if the two transcript lines use the same name, or the kicked
session appears to have been lost.
TEXT
