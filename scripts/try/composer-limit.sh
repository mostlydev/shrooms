#!/usr/bin/env bash
# Seed a draft fixture for testing the live UTF-8 byte limit.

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
const { writeFileSync } = await import("node:fs");
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  service.joinPath({ agent_id: "agy:fixture", context_path: process.env.TRY_ROOM,
    process_metadata: { session_kind: "harness_cli", host_id: "fixture-remote", pid: 1234, process_started_at: "fixture" } });
  writeFileSync(process.env.TRY_WORK + "/limit-4095.txt", "@agy " + "é".repeat(2047) + "a");
} finally { service.close(); }
JS
cat <<TEXT
In a scratch PTY, paste the content of $TRY_WORK/limit-4095.txt into the
composer. The recipient prefix is not counted. At widths 60, 80, and 120,
expect 4095/4096 B with or without color. Type b (expect 4096/4096 B),
then c (expect 1 B over 4096). Press Enter. Nothing should send and the
draft must remain editable. Delete c, then press Enter. One 4096-byte
message should reach the intended recipient in the scratch transcript.
TEXT
