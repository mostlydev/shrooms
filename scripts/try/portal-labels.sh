#!/usr/bin/env bash
# Check how the portal names members (harness labels, short suffixes, people by username) in the basic theme, without touching live rooms or the real HOME.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The portal-labels scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1
export HOME="$TRY_WORK/home"
mkdir -p "$HOME"

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
ROOMS="$TRY_WORK/bin/rooms"

# Stand-in processes keep the scratch members alive as exact processes.
# Every one is stopped when this scenario exits.
export LABELS_PIDS="$TRY_WORK/labels-stand-ins"
: > "$LABELS_PIDS"
cleanup() {
  if [ -f "$LABELS_PIDS" ]; then
    while read -r pid; do
      [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
    done < "$LABELS_PIDS"
    rm -f "$LABELS_PIDS"
  fi
}
trap cleanup EXIT

mkdir -p "$TRY_WORK/solo"
git -C "$TRY_WORK/solo" init --quiet

node --input-type=module - <<'JS'
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { createSystemProcessInspector } = await import(dist + "process-utils.js");

const host = os.hostname();
const inspector = createSystemProcessInspector({ cacheTtlMs: 0 });
const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms));

async function standIn() {
  const child = spawn("sleep", ["86400"], { detached: true, stdio: "ignore" });
  child.unref();
  fs.appendFileSync(process.env.LABELS_PIDS, `${child.pid}\n`);
  for (let attempt = 0; attempt < 50; attempt++) {
    const seen = inspector.inspect(child.pid);
    if (seen && seen.startTime) return { pid: child.pid, started: seen.startTime.trim() };
    await sleepFor(20);
  }
  throw new Error("A stand-in process did not appear in the process list.");
}

const member = async (harness, session) => {
  const proc = await standIn();
  return {
    session_kind: "harness_cli", harness_name: harness, harness_session_id: `harness:${session}`,
    harness_pid: proc.pid, harness_process_started_at: proc.started, host_id: host, harness_host_id: host
  };
};

const main = fs.realpathSync(process.env.TRY_ROOM);
const solo = fs.realpathSync(path.join(process.env.TRY_WORK, "solo"));
const person = "human:operator:chat:9a8b7c6d";

const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  // Antigravity members are stored with harness_name "antigravity" and ids that start with agy:.
  for (const [id, harness] of [
    ["agy:3f1c0a9e", "antigravity"], ["agy:8b2d4e71", "antigravity"], ["claude:1a2b3c4d", "claude"],
    ["codex:5e6f7a8b", "codex"], ["codex:c4d2e9f0", "codex"], ["grok:2222bbbb", "grok"]
  ]) {
    service.joinPath({ context_path: main, agent_id: id, process_metadata: await member(harness, `labels-${id.replace(":", "-")}`) });
  }
  const soloRoom = service.joinPath({ context_path: solo, agent_id: "claude:7c7c7c7c",
    process_metadata: await member("claude", "labels-solo") }).room_id;
  service.joinPath({ context_path: solo, agent_id: person, process_metadata: { session_kind: "human_chat" } });
  service.sendMessage({ room_id: soloRoom, agent_id: person, body: "Please check the label of this message." });
} finally {
  service.close();
}
JS

cat <<'TEXT'
The portal starts next with the basic theme and without opening a browser (this scenario's HOME is a scratch
folder, so a browser started from here would have an empty profile). It prints a private launch file: open
that file in your own browser within 60 seconds, for example by dragging it onto a browser window.
Stop the portal with Ctrl+C.
Run it as: scripts/try-pr <PR>@<SHA> portal-labels --no-chat

What to look for under Rooms:
  - "room" lists its members as:  agy 3f1c, agy 8b2d, claude, codex 5e6f, codex c4d2, grok  (each with its state).
  - "solo" lists one member as "claude" with no suffix. The person is not in the member list.
  - Hovering a member shows its full id (for example agy:3f1c0a9e) as a tooltip.
  - Click "solo": its message is from "operator".
Fail if:
  - A main label shows a full id such as agy:3f1c0a9e or human:operator:chat:9a8b7c6d, an agy member is labelled
    "antigravity", the single claude in "solo" has a suffix, the person shows as anything but "operator", or
    anything from outside this scratch directory appears.
TEXT

# Ctrl+C (or a TERM) from the operator is the normal way to finish: clean up and exit 0.
# A portal that stops on its own with an error makes this scenario fail.
stopped=0
trap 'stopped=1' INT TERM
"$ROOMS" portal --theme basic --no-open && status=0 || status=$?
if [ "$stopped" = 1 ] || [ "$status" = 130 ] || [ "$status" = 143 ]; then
  exit 0
fi
exit "$status"
