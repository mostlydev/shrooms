#!/usr/bin/env bash
# Seed two throwaway rooms for the host overview.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] || [ "$TRY_ROOM" != "$TRY_WORK/room" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi

node --input-type=module - <<'JS'
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { TalkingStickService } = await import(pathToFileURL(path.join(process.env.TRY_CLONE, "dist/index.js")).href);
const peer = path.join(process.env.TRY_WORK, "fixture-peer");
fs.mkdirSync(peer);
fs.writeFileSync(path.join(peer, "package.json"), "{}");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  service.openRoom({ context_path: process.env.TRY_ROOM });
  const { room_id } = service.joinPath({ context_path: peer, agent_id: "claude:fixture" });
  service.addBlocker({ room_id, agent_id: "claude:fixture", body: "Choose which sample should run first" });
} finally {
  service.close();
}
JS

cat <<'TEXT'
In chat, enter /snapshot. Expect 2 rooms and the blocker under #fixture-peer.
Use /rooms to navigate to fixture-peer and read the same blocker.
Fail if the overview omits the other room's blocker or navigation cannot reach it.
TEXT
