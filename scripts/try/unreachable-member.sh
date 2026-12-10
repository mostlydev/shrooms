#!/usr/bin/env bash
# Seed live members that nothing can wake, next to one that is listening (#509).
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

# The try-pr shell becomes tt chat, so its process stays alive while you look:
# every fixture member borrows it as a running harness process.
FIXTURE_RUNNER_PID="${TRY_PR_PID:-$PPID}" node --input-type=module - <<'JS'
const { hostname } = await import("node:os");
const { writeFileSync } = await import("node:fs");
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { createSystemProcessInspector } = await import(dist + "process-utils.js");
const pid = Number(process.env.FIXTURE_RUNNER_PID);
const started = createSystemProcessInspector().inspect(pid)?.startTime;
if (!started) throw new Error("Cannot identify the scratch runner process.");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const host_id = hostname();
  const join = (agent_id, harness_name) => service.joinPath({ agent_id, context_path: process.env.TRY_ROOM,
    process_metadata: { session_kind: "harness_cli", host_id, pid, process_started_at: started,
      harness_name, harness_session_id: `harness:${agent_id}` } });
  const { room_id } = join("claude:fixture-listening", "claude");
  writeFileSync(process.env.TRY_WORK + "/room-id", room_id);
  join("agy:fixture-never-waited", "antigravity");
  join("codex:fixture-between-waits", "codex");
  const receiver = (agent_id, receiver_id) => service.registerReceiver({ agent_id, room_id, receiver_id, host_id, pid,
    process_started_at: started, cursor_event_seq: 0 });
  // claude keeps a live parked wait; codex ran one earlier and is between waits.
  receiver("claude:fixture-listening", "fixture-claude");
  receiver("codex:fixture-between-waits", "fixture-codex");
  service.unregisterReceiver({ agent_id: "codex:fixture-between-waits", room_id, receiver_id: "fixture-codex", cursor_event_seq: 0 });
} finally { service.close(); }
JS

# Lets you play agy reading its held messages, from a second terminal.
cat > "$TRY_WORK/agy-reads.sh" <<SH
#!/usr/bin/env bash
set -euo pipefail
export TALKING_STICK_DATA_DIR='$TRY_WORK/data' TT_SERVER_STATE_DIR='$TRY_WORK/server'
node --input-type=module - <<'JS'
const { TalkingStickService } = await import('$TRY_CLONE/dist/index.js');
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  // Read as the member without rejoining, so its recorded harness process stays the same.
  const room_id = (await import("node:fs")).readFileSync('$TRY_WORK/room-id', "utf8").trim();
  const result = await service.waitForTurn({ agent_id: "agy:fixture-never-waited", room_id, max_wait_ms: 0,
    mode: "parked", include_events: true, after_event_seq: 0 });
  console.log("agy read", (result.events ?? []).filter(e => e.event_type === "message_sent").length, "message(s).");
} finally { service.close(); }
JS
SH
chmod +x "$TRY_WORK/agy-reads.sh"

cat <<TEXT
Use a terminal of about 100 columns.
1. The footer reads "agy unreachable" for the member nothing can wake and that has never
   checked in. "claude" (listening) and "codex" (between waits, messages held)
   are not marked "unreachable".
2. /who lists "agy unreachable". One line names agy
   with the fix: run tt standby --json in its pane, or keep tt wait --park --json
   running. codex is not listed there.
3. Send "@agy hello". Its header shows "you → agy !" (not delivered).
   Send "@codex hello". Its header shows "…": codex has run a wait before, so the
   message is held for it and not reported as unreachable.
   Send "@claude hello". It shows "…" until a receipt arrives.
4. In a second terminal run: $TRY_WORK/agy-reads.sh
   Within a second the "@agy hello" header turns from "!" to "✓".
Fail if agy shows active or idle, if codex or claude shows unreachable, if /who has no
explanation or fix, if "@agy hello" shows "…" or "✓" before step 4, if
"@codex hello" shows "!", or if the "!" never turns to "✓" after step 4.
TEXT
