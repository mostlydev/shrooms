#!/usr/bin/env bash
# Verify orphaned room cleanup with the actual CLI and a throwaway profile.
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"
scratch=$(cd "$TRY_WORK" && pwd -P)
case "$scratch" in /tmp/shrooms-try-*|/private/tmp/shrooms-try-*) ;; *) exit 1 ;; esac
[ "${TALKING_STICK_DATA_DIR:-}" = "$TRY_WORK/data" ] &&
  [ "${TT_SERVER_STATE_DIR:-}" = "$TRY_WORK/server" ] &&
  [ "$(pwd -P)" = "$scratch/room" ] || exit 1

mkdir -m 700 "$scratch/home" "$scratch/leftover"
export HOME="$scratch/home"
room_id=$(node --input-type=module - "$TRY_CLONE" "$scratch/leftover" <<'JS'
import os from "node:os";
import { pathToFileURL } from "node:url";
const [clone, folder] = process.argv.slice(2);
const { TalkingStickService } = await import(pathToFileURL(clone + "/dist/index.js").href);
const service = new TalkingStickService();
let roomId;
try {
  for (const [agent, pid, label] of [["claude:dead", 2_000_000_000, "Leftover A"], ["codex:dead", 2_000_000_001, "Leftover B"]]) {
    const result = service.joinPath({ agent_id: agent, context_path: folder, process_metadata: {
      pid, host_id: os.hostname(), process_started_at: "2026-01-01T00:00:00Z", display_name: label
    } });
    roomId = result.room_id;
  }
  console.log(roomId);
} finally { service.close(); }
JS
)
rmdir "$scratch/leftover"
tt="$scratch/bin/tt"
out=$("$tt" room archive "$room_id" --text)
printf '%s\n' "$out"
grep -Fx 'Archived leftover.' <<< "$out" >/dev/null
grep -Fx -- '- Leftover A: removed from the room.' <<< "$out" >/dev/null
grep -Fx -- '- Leftover B: removed from the room.' <<< "$out" >/dev/null
"$tt" room list --archived --json | node -e '
  const assert = require("node:assert/strict");
  const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  assert(result.rooms.some(room => room.room_id === process.argv[1] && room.archived_at));
' "$room_id"
"$tt" room remove '#leftover' --text
"$tt" room list --archived --json | node -e '
  const assert = require("node:assert/strict");
  const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  assert(!result.rooms.some(room => room.room_id === process.argv[1]));
' "$room_id"
echo "PASS: archived two dead members by id after the folder vanished, then deleted the archive by name."
