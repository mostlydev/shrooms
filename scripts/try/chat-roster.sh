#!/usr/bin/env bash
# Seed a crowded room without launching any harness or touching live state.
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
const { getCurrentProcessStartedAt } = await import(process.env.TRY_CLONE + "/dist/process-utils.js");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const first = "claude:fixture-first";
  const actors = [first, "claude:fixture-second", "codex:fixture-first", "codex:fixture-second",
    "grok:fixture-member", "agy:fixture-member", "opencode:fixture-member", "codex:fixture-third"];
  const join = agent_id => service.joinPath({ agent_id, context_path: process.env.TRY_ROOM,
    process_metadata: { session_kind: "harness_cli", host_id: "fixture-remote", pid: 1234, process_started_at: "fixture" } });
  const { room_id } = join(first);
  for (const agent of actors.slice(1)) join(agent);
  service.registerStandby({ room_id, agent_id: actors[1], transport: "manual" });
  service.registerKeeper({ alias: "floor-keeper", agent_id: "codex:fixture-keeper", endpoint: {
    transport: "codex_queue", address: "fixture-keeper", host_id: hostname(), harness_session_id: "harness:fixture-keeper",
    pid: process.pid, process_started_at: getCurrentProcessStartedAt(), secret: null
  } });
  service.setRoomKeeper({ room_id, agent_id: "human:fixture", alias: "floor-keeper" });
} finally { service.close(); }
JS
cat <<'TEXT'
Use a terminal at roughly 60, 80, and 120 columns.
The rule above the prompt shows the room path and [floor-keeper]. The bottom line
shows members and a +N overflow where names do not fit. It does not show the
keeper alias or a reconfirm count. In /who, both Claude IDs are visible, the one
parked member says standby, and the roster glyph legend explains the footer.
Open slash completion and check the blank row before choices. If you attach with
tt chat --mouse, clicking +N opens the same roster without discarding a draft.
Fail if the footer hides the keeper by taking over the rule, renames two members
to the same display, or if the roster, legend or menu separator is missing.
TEXT
