#!/usr/bin/env bash
# Rehearse set goals (`rooms goal ... --set`, `--set-goal SG<N>`, `rooms status <set>`, chat `/set` and `/goals`)
# without touching live rooms or real HOME.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The set-goals scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1

# Set "flux", in saved order:
# - api:  open; G1 -> SG1 closed done with evidence, G2 open (unlinked)
# - ops:  open; G1 -> SG1 open
# - docs: folder whose room is not open yet
mkdir -p "$TRY_WORK/workspaces/api" "$TRY_WORK/workspaces/ops" "$TRY_WORK/workspaces/docs"
for name in api ops docs; do git -C "$TRY_WORK/workspaces/$name" init --quiet; done

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
TT="$TRY_WORK/bin/tt"
ROOMS="$TRY_WORK/bin/rooms"

"$TT" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null

node --input-type=module - <<'JS'
import fs from "node:fs";
import path from "node:path";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const work = (name) => fs.realpathSync(path.join(process.env.TRY_WORK, "workspaces", name));

const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const api = service.joinPath({ agent_id: "claude:try-api", context_path: work("api") }).room_id;
  const ops = service.joinPath({ agent_id: "codex:try-ops", context_path: work("ops") }).room_id;
  service.saveRoomSet({
    name: "flux",
    members: [
      { canonical_path: work("api"), room_id: api },
      { canonical_path: work("ops"), room_id: ops },
      { canonical_path: work("docs"), room_id: null }
    ]
  });
  const sg = service.addSetGoal({
    set_name: "flux",
    agent_id: "human:try-lead",
    brief: "Ship synchronized set release",
    completion_criterion: "api and ops goals closed with evidence"
  });
  const apiGoal = service.addGoal({
    room_id: api,
    agent_id: "human:try-lead",
    brief: "Ship API endpoint",
    completion_criterion: "API tests green",
    set_goal_id: sg.goal_id
  });
  service.closeGoal({
    room_id: api,
    agent_id: "claude:try-api",
    goal_id: apiGoal.goal_id,
    status: "done",
    evidence: "API suite green on 42 tests"
  });
  service.addGoal({
    room_id: api,
    agent_id: "human:try-lead",
    brief: "Clean up old debug logs",
    completion_criterion: "No stray debug files"
  });
  service.addGoal({
    room_id: ops,
    agent_id: "human:try-lead",
    brief: "Roll out ops config",
    completion_criterion: "Canary passes health checks",
    set_goal_id: sg.goal_id
  });
} finally {
  service.close();
}
JS

echo "Set goal rollup (rooms goal show SG1):"
"$ROOMS" goal show SG1 --text --agent human:try-lead
echo
echo "Live view (rooms status flux):"
"$ROOMS" status flux --text --agent human:try-lead
echo

cat <<'TEXT'
What to look for:
  - rooms goal show SG1: shows "SG1 (set flux · open · 1/2 done, 1 open)", "Rollup: 1/2 done, 1 open (2/3 set rooms with linked goals)",
    "api G1 (done)  Ship API endpoint" with evidence, and "ops G1 (open)  Roll out ops config".
  - rooms status flux: summary ends with "· 1 set goal", shows "Set goals: 1 open" with "SG1 · 1/2 done, 1 open · Ship synchronized set release",
    api shows open G2 (unlinked), ops shows "G1 → SG1 · Roll out ops config", docs shows "not open yet".
  - In tt chat, type /set (check 100x30 and 55x24): a blank row sits above the panel, the wide header shows "1 set goal"
    (narrow 55x24 omits it so the header fits without clipping), and the SG1 rollup line appears below the header
    ("SG1 · 1/2 done, 1 open · Ship synchronized set release" wide; "SG1 · 1/2 done · ..." narrow).
    Press g to open the scrollable Set goals view (showing SG1's criterion and both linked children), then Esc to return to rooms.
    Press Down to ops: "G1 → SG1 · Roll out ops config" appears under ops.
    Press Enter on ops: switches to ops. Type /goals: shows "Open goals (1):" and "G1 → SG1 (open) · Roll out ops config".
    Open /set, press Enter on api, then type /goals all: shows "G1 → SG1 (done)" and "G2 (open)".
    Esc closes /set; /quit exits cleanly.
Fail if:
  - Any room from outside $TRY_WORK appears, SG1 rollup counts are wrong, G1 -> SG1 link is missing in /set or /goals,
    rooms status creates docs, or there is no blank row above the /set panel.
TEXT
