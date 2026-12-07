#!/usr/bin/env bash
# Show the orrery portal theme on scratch rooms, keepers and workers, in a real browser, without touching live rooms or the real HOME.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The portal-orrery scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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
if [ "${PORTAL_PANEL_E2E:-}" = 1 ] || [ "${PORTAL_NEEDS_E2E:-}" = 1 ] || [ "${PORTAL_ORRERY_FLEET_WORK:-}" = 1 ]; then
  export PORTAL_ORRERY_DENSE=1
fi
export HOME="$TRY_WORK/home"
# Keep this rehearsal free of desktop launches even when an app choice is clicked.
unset TT_DISABLE_KEEPER_OPEN
export TT_KEEPER_OPEN_REHEARSAL=1
mkdir -p "$HOME"

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
ROOMS="$TRY_WORK/bin/rooms"

# Stand-in processes give the scratch members and keepers a real, exact process
# to be alive as. Every one is stopped when this scenario exits.
export ORRERY_PIDS="$TRY_WORK/orrery-stand-ins"
: > "$ORRERY_PIDS"
cleanup() {
  if [ -f "$ORRERY_PIDS" ]; then
    while read -r pid; do
      [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
    done < "$ORRERY_PIDS"
    rm -f "$ORRERY_PIDS"
  fi
}
trap cleanup EXIT

for name in beta gamma; do
  mkdir -p "$TRY_WORK/$name"
  git -C "$TRY_WORK/$name" init --quiet
done

# Seed rooms, keepers and the scratch server's worker rows. Nothing here starts
# a server, a harness or launchd.
node --input-type=module - <<'JS'
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { createSystemProcessInspector } = await import(dist + "process-utils.js");
const { prepareServerRoot } = await import(dist + "server/root.js");
const { ServerStore, serverDatabasePath } = await import(dist + "server/state.js");
const { serverPaths } = await import(dist + "server/run.js");

const host = os.hostname();
const operator = "human:try-lead";
const inspector = createSystemProcessInspector({ cacheTtlMs: 0 });
const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms));

async function standIn() {
  const child = spawn("sleep", ["86400"], { detached: true, stdio: "ignore" });
  child.unref();
  fs.appendFileSync(process.env.ORRERY_PIDS, `${child.pid}\n`);
  for (let attempt = 0; attempt < 50; attempt++) {
    const seen = inspector.inspect(child.pid);
    if (seen && seen.startTime) return { pid: child.pid, started: seen.startTime.trim() };
    await sleepFor(20);
  }
  throw new Error("A stand-in process did not appear in the process list.");
}

const member = (harness, session, proc) => ({
  session_kind: "harness_cli", harness_name: harness, harness_session_id: `harness:${session}`,
  harness_pid: proc.pid, harness_process_started_at: proc.started, host_id: host, harness_host_id: host
});

const alpha = fs.realpathSync(process.env.TRY_ROOM);
const beta = fs.realpathSync(path.join(process.env.TRY_WORK, "beta"));
const gamma = fs.realpathSync(path.join(process.env.TRY_WORK, "gamma"));
const gone = path.join(beta, "gone");
const at = new Date().toISOString();

const procs = {};
for (const name of ["stick", "peer", "held", "grok", "lost", "keeper", "spare"]) procs[name] = await standIn();

const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
const working = [];
let alphaRoom;
try {
  // alpha: two claude members (one holds the stick), a held codex worker, an open blocker, a goal, a keeper.
  alphaRoom = service.joinPath({ context_path: alpha, agent_id: "claude:1a2b3c4d", process_metadata: member("claude", "orrery-stick", procs.stick) }).room_id;
  service.joinPath({ context_path: alpha, agent_id: "claude:1a2b9f00", process_metadata: member("claude", "orrery-peer", procs.peer) });
  service.joinPath({ context_path: alpha, agent_id: "codex:5e6f7a8b", process_metadata: member("codex", "orrery-held", procs.held) });
  await service.waitForTurn({ room_id: alphaRoom, agent_id: "claude:1a2b3c4d", max_wait_ms: 0, auto_claim: true, allow_solo_claim: true });
  service.addGoal({ room_id: alphaRoom, agent_id: "claude:1a2b3c4d", brief: "Ship the sample", completion_criterion: "The sample runs green" });
  service.addBlocker({ room_id: alphaRoom, agent_id: "codex:5e6f7a8b", body: "Choose which sample runs first\nBoth are ready; only one can go first." });
  service.sendMessage({ room_id: alphaRoom, agent_id: "claude:1a2b3c4d", body: "Holding the stick while the sample builds." });
  service.sendMessage({ room_id: alphaRoom, agent_id: "claude:1a2b9f00", body: "Reviewing the sample output." });

  // Two keepers: desk keeps alpha and stays reachable; spare keeps nothing and becomes unreachable.
  for (const [alias, agent, proc] of [["desk", "codex:9d9d9d9d", procs.keeper], ["spare", "codex:8e8e8e8e", procs.spare]]) {
    service.registerKeeper({ alias, agent_id: agent, endpoint: {
      transport: "codex_queue", address: `orrery-${alias}`, secret: null,
      harness_session_id: `harness:orrery-${alias}`, host_id: host, pid: proc.pid, process_started_at: proc.started
    } });
  }
  service.setRoomKeeper({ room_id: alphaRoom, agent_id: operator, alias: "desk" });

  // beta: no keeper, a grok worker whose folder is gone.
  service.joinPath({ context_path: beta, agent_id: "grok:2222bbbb", process_metadata: member("grok", "orrery-grok", procs.grok) });
  // gamma: no keeper, one member whose process has ended.
  service.joinPath({ context_path: gamma, agent_id: "claude:7c7c7c7c", process_metadata: member("claude", "orrery-lost", procs.lost) });

  if (process.env.PORTAL_ORRERY_DENSE === "1") {
    // A busy history exercises the chat sheet without a real harness.
    for (let i = 1; i <= 24; i++) {
      service.sendMessage({ room_id: alphaRoom, agent_id: i % 2 ? "claude:1a2b3c4d" : "claude:1a2b9f00",
        body: i === 24 ? "Latest update: the sample passed and is ready to review." :
          `Sample update ${i}: reviewed the output and noted the next check.` });
    }
    const complete = service.addGoal({ room_id: alphaRoom, agent_id: "claude:1a2b3c4d",
      brief: "Prepare the sample", completion_criterion: "The inputs are ready" });
    service.closeGoal({ room_id: alphaRoom, agent_id: "claude:1a2b3c4d", goal_id: complete.goal_id,
      status: "done", evidence: "Fixture inputs are ready." });
    // Fill the orbit below the top-left controls, with 15 active rooms in all.
    for (let i = 1; i <= 12; i++) {
      const folder = path.join(process.env.TRY_WORK, `fixture-room-${String(i).padStart(2, "0")}`);
      fs.mkdirSync(folder);
      const room = service.openRoom({ context_path: folder });
      if (i <= 8) service.setRoomKeeper({ room_id: room.room_id, agent_id: operator, alias: "desk" });
      else if (i <= 10) service.setRoomKeeper({ room_id: room.room_id, agent_id: operator, alias: "spare" });
      if (process.env.PORTAL_ORRERY_FLEET_WORK === "1" && i <= 7) {
        const session = `orrery-fixture-${i}`;
        const proc = await standIn();
        const agent = `codex:${i.toString(16).padStart(8, "0")}`;
        service.joinPath({ context_path: folder, agent_id: agent, process_metadata: member("codex", session, proc) });
        working.push({ folder, session, proc, stalled: i === 7 });
      }
    }
    const folder = path.join(process.env.TRY_WORK, "fixture-archived");
    fs.mkdirSync(folder);
    const room = service.openRoom({ context_path: folder });
    service.setRoomArchived({ room_id: room.room_id, agent_id: operator, archived: true });
  }
} finally {
  service.close();
}
process.kill(procs.lost.pid);
process.kill(procs.spare.pid);

const serverDir = prepareServerRoot(process.env.TALKING_STICK_DATA_DIR).dir;
const store = new ServerStore(serverDatabasePath(serverDir));
const add = (id, harness, cwd, session, proc, state = "idle") => {
  store.addWorker({ worker_id: id, harness, cwd, permissions: { harness, mode: "default" }, env: [] }, operator, at);
  store.recordGeneration({ worker_id: id, generation: 1, pid: proc.pid, process_started_at: proc.started, pgid: proc.pid,
    session_id: session, state, started_at: at });
};
try {
  add("orrery-codex", "codex", alpha, "orrery-held", procs.held);
  store.hold("orrery-codex", "auth_required", at);
  // Held across two server startups, so it also reads as stale.
  store.countHeldStartup();
  store.countHeldStartup();
  fs.mkdirSync(gone, { recursive: true });
  add("orrery-grok", "grok", gone, "orrery-grok", procs.grok);
  fs.rmSync(gone, { recursive: true });
  if (working.length) {
    // A live stand-in pins the scratch owner lock. This reports working generations
    // without a real server, native harnesses, or a socket that can receive work.
    fs.writeFileSync(serverPaths(serverDir).lock, JSON.stringify({
      pid: procs.keeper.pid, process_started_at: procs.keeper.started, socket_path: null
    }), { flag: "wx", mode: 0o600 });
    for (const { folder, session, proc, stalled } of working) {
      add(session, "codex", folder, session, proc, "busy");
      if (stalled) {
        const then = new Date(Date.parse(at) - 45 * 60_000).toISOString();
        store.updateGeneration(session, 1, { turn_phase: "tool", tool_started_at: then, turn_started_at: then,
          last_progress_at: then, last_model_activity_at: then, tool_notice_ms: 30 * 60_000 });
      }
    }
  }
} finally {
  store.close();
}
JS

if [ "${PORTAL_PANEL_E2E:-}" = 1 ] || [ "${PORTAL_NEEDS_E2E:-}" = 1 ] || [ "${PORTAL_START_ROOM_E2E:-}" = 1 ]; then
  node "$TRY_CLONE/scripts/try/portal-panel-e2e.mjs"
  exit
fi

if [ "${PORTAL_ORRERY_DENSE:-}" = 1 ]; then
  cat <<'TEXT'
Dense Orrery: 15 active rooms, 2 keepers and 1 archived room. No desktop app opens.
With PORTAL_ORRERY_FLEET_WORK=1, fixture rooms 01–06 breathe, 07 has a stalled
tool and stays still, and a held arc stays amber without pulsing. Quiet caps
don't pulse or say "quiet". Reduced motion shows a stronger live arc instead.
Try 1280 and 1000px: each ring's name sits below the caps and room labels.
At 800px the ring names label the room groups in the list.
At about 1000x800, click + New keeper and click the name field and Codex desktop.
The field must receive input and the choice must report waiting. No room may
open behind it. The + has no tooltip while the panel is open.
Open Archived instead, then right-click a room. The drawer and context menu
must receive clicks above any room caps, orbit labels or rings behind them.
Below 900px, check the two controls stay in the list and can still be used.
Both panels close with ×, the opener, Escape, or a click outside. Outside
clicks leave New keeper open when its name contains an unsaved draft.
For automated browser checks, set PORTAL_PANEL_E2E=1 or PORTAL_NEEDS_E2E=1 (agent-browser).
At 1280px, open "room": the latest sample update is visible at the bottom
without scrolling. Only the orbit has Add member. Scroll up and send a test
message, then check that the sheet returns to the bottom. Open "1 goal" in
the header: "Prepare the sample" is not listed. The sheet links to the needs
dock instead of repeating it. Click a need summary or press Enter on it to
open its room. Answer stays in the dock and does not open the room.
At 800x800 the needs dock is above the fleet. Open a room and use its needs
link to return to and focus that need. Members and Add remain in the sheet.
Tab to the orbit + or a member circle and press Enter in the wide layout to
open the picker or select that member as recipient.
TEXT
else
cat <<'TEXT'
The portal starts next without opening a browser (this scenario's HOME is a scratch folder, so a browser
started from here would have an empty profile). It prints a private launch file: open that file in your own
browser within 60 seconds, for example by dragging it onto a browser window. Look at the page at about
1280x800, then narrower than 900px, then with the system in light mode and with reduced motion on.
Stop the portal with Ctrl+C.
Run it as: scripts/try-pr <PR>@<SHA> portal-orrery --no-chat

What to look for:
  - Header: the mushroom-cap glyph beside "shrooms" and "Live", without fleet totals or a theme switcher.
  - Fleet: a dotted ring "desk" with the room "room" on it; a dotted amber ring "spare"; a dashed "No keeper" ring
    with beta and gamma. Rooms are domed caps with
    one arc per member. "room" has a red outline, a red "1" badge and an amber "1" badge; beta has an amber badge.
    Rooms can be dragged onto another keeper's ring (do not drop one unless you mean to reassign it).
  - Needs dock (above the fleet on narrow screens): "N things need you", in this order: the blocker "Choose which sample runs first",
    "grok · beta is missing its folder", "codex · room is held: auth_required", then "claude · gamma is lost" as
    information. Each action the portal offers is an enabled button (Answer, Resume, Remove…); one the portal
    does not offer stays disabled. Restart, pause, stop and remove ask before they run.
  - Click "room" (or Tab to it and press Enter): members around a core, a spoke from the core to "claude 1a2b3"
    (the stick holder), "claude 1a2b9", and "codex" with an amber ring, a dotted outer ring and
    "stale: held across 2 restarts". The sheet shows the keeper link "desk", the link to the dock,
    the "1 goal" toggle and two messages labelled "claude 1a2b3" and "claude 1a2b9".
    Change keeper is in the room menu. The composer has no "To" dropdown: plain text goes to the room,
    @mentions and /commands open autocomplete above the box, and Send is enabled.
  - Escape, "All rooms" or a click on the dimmed backdrop returns to the fleet with focus back on the room.
  - beta: "grok" has a broken red ring and "folder missing"; its detail says the folder is gone.
  - Click "desk" or "spare" on its ring (or the keeper name in the sheet): the keeper view lists its rooms,
    its reachability and a "Conversation" section ("No messages with this keeper yet." at first), and compose
    targets only that keeper.
  - Below 900px wide: a plain list of keepers and rooms; opening a room shows the sheet full width with
    the Members list and Add member button.

Steps to try by hand:
  1. Open "room", type a line with no @mention, press Shift+Enter, then type a second line.
     Press Enter to send both lines to the room. Send reads "Sending…" and cannot be clicked twice. The box empties,
     a line under Send starts with "Posted", and the message then appears under
     "Recent messages" from the stream as yours. Typing in the box again clears the "Posted…" line.
  2. Still in "room", type "@cl" to open the completion list, pick "claude:1a2b9f00" with Tab or Enter (does not send),
     type a message and press Cmd+Enter (or click a member circle to insert its @mention). The box empties and the line reads
     "Posted · recipient not woken". Send says "Send", not "Try again", and the message appears in the room from the stream.
     Type "/" to see portal slash commands; try "/go beta" to switch rooms and "/go room" to return.
  3. On the blocker card in "room", press Answer: the Answer button disappears and a single chat-style reply box opens
     in place with no Send/Cancel pair. Press Escape (or type and clear the box) to cancel without closing the sheet.
  4. Close the room, click "spare" (the unreachable keeper), type a private message and press Ctrl+Enter. The line reads
     "Not sent: the keeper could not be reached", the words stay in the box, and Send says "Send". If the
     conversation shows your question, its delivery word is "refused".
Fail if:
  - Any main label shows a full id such as claude:1a2b3c4d (tooltips may), a member has an invented name,
    a control for an action the portal does not offer is enabled, an action marked to ask first runs without
    asking, a sent message is shown before it arrives from the stream or is shown twice, a "Posted…" message
    leaves its words in the box or offers "Try again", the unreachable keeper's message clears the box or says
    "Sent", a held or folder-missing worker or the blocker is easy to miss, anything animates with reduced
    motion on, the browser console reports a blocked script, style or connection, or anything from outside this
    scratch directory appears.
TEXT
fi

# Ctrl+C (or a TERM) from the operator is the normal way to finish: clean up and exit 0.
# A portal that stops on its own with an error makes this scenario fail.
stopped=0
trap 'stopped=1' INT TERM
"$ROOMS" portal --theme orrery --no-open && status=0 || status=$?
if [ "$stopped" = 1 ] || [ "$status" = 130 ] || [ "$status" = 143 ]; then
  exit 0
fi
exit "$status"
