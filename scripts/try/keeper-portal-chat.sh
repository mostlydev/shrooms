#!/usr/bin/env bash
# Seed a registered but unreachable keeper in an isolated profile.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] || [ "$TRY_ROOM" != "$TRY_WORK/room" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi

node --input-type=module - <<'JS'
import path from "node:path";
import { pathToFileURL } from "node:url";
const { TalkingStickService } = await import(pathToFileURL(path.join(process.env.TRY_CLONE, "dist/index.js")).href);
const hostId = "unreachable-fixture-host";
const service = new TalkingStickService({
  dataDir: process.env.TALKING_STICK_DATA_DIR, hostId, processLivenessChecker: () => "alive"
});
try {
  service.openRoom({ context_path: process.env.TRY_ROOM });
  service.registerKeeper({ alias: "try-keeper", agent_id: "codex:fixture", endpoint: {
    transport: "codex_queue", address: "fixture-session", secret: null, host_id: hostId,
    harness_session_id: "harness:fixture-session", pid: 4242, process_started_at: "fixture start"
  } });
} finally { service.close(); }
JS

cat <<'TEXT'
In chat, enter /keeper and check the private-conversation hint.
Enter /keeper message try-keeper sample question. Expect "Keeper try-keeper · refused".
Enter /keeper messages try-keeper. Expect "you: sample question" in the private view.
Fail if the message is called delivered or appears as an ordinary room message.
This fixture does not start a worker, a harness, or a real keeper.
TEXT
