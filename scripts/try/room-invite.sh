#!/usr/bin/env bash
# Seed an isolated invite rehearsal for scripts/try-pr.
# Never starts a live server daemon or real harness process.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The invite scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "The invite scenario needs the isolated room, data, and server paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1

# Provide a stub codex binary and skill inside the scratch directory so
# `rooms invite --print` exercises preflight without touching the real home dir.
mkdir -p "$TRY_WORK/home/.agents/skills/rooms"
printf '# rooms skill stub\n' > "$TRY_WORK/home/.agents/skills/rooms/SKILL.md"
printf '#!/bin/sh\nexit 0\n' > "$TRY_WORK/bin/codex"
chmod +x "$TRY_WORK/bin/codex"

room_id=$(tt join --agent human:try-lead --json | node -e '
  const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  console.log(data.room_id);
')

echo "Previewing rooms invite codex --print:"
HOME="$TRY_WORK/home" rooms invite codex --in "$room_id" --print
echo

# Record a real invite event + token and simulate the invited codex joining
# with TT_INVITE_ID (no live server daemon or background process).
node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const mod = await import(pathToFileURL(process.env.TRY_CLONE + "/dist/index.js").href);
  const commands = new mod.TalkingStickCommands(new mod.TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR }));
  try {
    const actor = mod.deriveHumanCliIdentity({ username: "try-lead" });
    const created = commands.createRoomInvite(actor, {
      room_id: process.argv[1],
      harness: "codex",
      mode: "headless",
      worker_id: "room-codex",
      restricted: false
    });
    const codex = mod.deriveHarnessCliIdentity({ env: { CODEX_THREAD_ID: "try-codex-session-1" } });
    // Clear short-lived fixture PIDs so chat shows codex as active instead of ended.
    codex.process_metadata.pid = null;
    codex.process_metadata.process_started_at = null;
    codex.process_metadata.harness_pid = null;
    codex.process_metadata.harness_process_started_at = null;
    commands.joinPath(codex, {
      context_path: process.env.TRY_ROOM,
      room_id: process.argv[1],
      invite_id: created.invite.invite_id
    });
  } finally {
    commands.close();
  }
' "$room_id"

cat <<'TEXT'
What to look for:
  - In the transcript, see the invite system line: "try-lead invited codex (headless)" followed by codex joining.
  - Type /who and press Enter: codex is listed as "codex (invited by try-lead)".
  - /rooms lists only this mock room; no live rooms appear.
Fail if: the invite transcript line is missing, /who omits "(invited by try-lead)", or a live room appears under /rooms.
TEXT
