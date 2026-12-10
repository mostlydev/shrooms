#!/usr/bin/env bash
# Seed readable roster states without touching live rooms.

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
FIXTURE_RUNNER_PID="${TRY_PR_PID:-$PPID}" node --input-type=module - <<'JS'
const { hostname } = await import("node:os");
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { createSystemProcessInspector } = await import(dist + "process-utils.js");
const pid = Number(process.env.FIXTURE_RUNNER_PID);
const started = createSystemProcessInspector().inspect(pid)?.startTime;
if (!started) throw new Error("Cannot identify the scratch runner process.");
const host_id = hostname();
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const join = (agent_id, metadata = {}) => service.joinPath({
    agent_id, context_path: process.env.TRY_ROOM,
    process_metadata: { host_id, pid, process_started_at: started, session_kind: "harness_cli", ...metadata }
  });
  const { room_id } = join("claude:holder");
  join("codex:next");
  join("grok:standby");
  join("agy:unreachable");
  join("ops:active");
  join("ci:idle");
  join("qa:away", { host_id: "fixture-other-host" });
  join("ui:lost", { harness_name: "claude", harness_session_id: "harness:fixture-lost",
    harness_host_id: host_id, harness_pid: pid, harness_process_started_at: started });
  service.registerStandby({ room_id, agent_id: "grok:standby", transport: "manual" });
  for (const agent_id of ["claude:holder", "codex:next", "ops:active", "ci:idle"]) {
    service.registerReceiver({ room_id, agent_id, receiver_id: agent_id,
      host_id, pid, process_started_at: started, cursor_event_seq: 0 });
    service.unregisterReceiver({ room_id, agent_id, receiver_id: agent_id, cursor_event_seq: 0 });
  }
  service.recordSessionLifecycle({ harness: "claude", sessionId: "fixture-lost", pid,
    processStartedAt: started, event: "SessionEnd", hookReason: "other" });
  const stale = service.db.prepare("UPDATE room_members SET last_seen_at = ? WHERE room_id = ? AND agent_id = ?");
  stale.run(new Date(Date.now() - 5 * 60_000).toISOString(), room_id, "ci:idle");
  stale.run(new Date(Date.now() - 24 * 60 * 60_000).toISOString(), room_id, "qa:away");
  // Seed both pin labels without launching a real harness or guardian.
  const expiry = new Date(Date.now() + 30 * 60_000).toISOString();
  service.db.prepare("UPDATE path_rooms SET state = 'owned', owner = ?, reserved_for = ?, lease_id = ?, lease_expires_at = ?, claim_expires_at = ? WHERE room_id = ?")
    .run("claude:holder", "codex:next", "fixture-lease", expiry, expiry, room_id);
} finally { service.close(); }
JS
cat <<'TEXT'
Resize this PTY to 60, 80, and 120 columns. Repeat with NO_COLOR=1 and in
both inline and fullscreen chat (pass --fullscreen to scripts/try-pr).
Look for holding and next at every width, full state words for visible
members, and +N when people do not fit. /who shows every member and explains
how to reach an unreachable member. Neither color nor animation is needed.
At 60 columns, open /who from the overflow with --mouse and confirm
an in-progress draft stays in the composer. Check the blank separator before
slash-completion choices while the footer is present.
Fail if holding or next disappears, if an ordinary state is glyph-only, if
the footer wraps, or if a truncated roster has no useful path into /who.
TEXT
