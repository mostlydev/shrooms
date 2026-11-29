#!/usr/bin/env bash
# Rehearse rooms up --panes against a fake Herdr, with no real agent, pane, server or launchd.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The pane handoff scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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
# A pane launch marks the folder trusted in each harness's config. Those are found
# through HOME and these variables; an agent's shell exports some of them (Grok sets
# GROK_HOME), which would send the mark to the real config. Clear them so every
# write lands under the fixture home.
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
TT="$TRY_WORK/bin/tt"
ROOMS="$TRY_WORK/bin/rooms"
fixture="$TRY_WORK/up-panes"
mkdir -p "$fixture/bin" "$fixture/home/.claude/skills/rooms" "$fixture/home/.agents/skills/rooms"
printf '# Fixture rooms skill\n' > "$fixture/home/.claude/skills/rooms/SKILL.md"
printf '# Fixture rooms skill\n' > "$fixture/home/.agents/skills/rooms/SKILL.md"
# Stand-ins named like the harnesses; none of them is ever a real agent.
for name in claude codex grok; do printf '#!/bin/sh\nexit 0\n' > "$fixture/bin/$name"; chmod +x "$fixture/bin/$name"; done

# A fake Herdr: it records every call, creates panes in a JSON file and reports started agents.
# Its agents never join the room, so the resumed panes show the join-window line.
cat > "$fixture/herdr" <<'JS'
#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const statePath = path.join(dir, "herdr-state.json");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "herdr-calls.log"), JSON.stringify(args) + "\n");
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { next: 2, panes: { "w1:p1": {} } };
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const ok = (result) => { console.log(JSON.stringify({ result })); process.exit(0); };
const fail = (code, message) => { console.error(JSON.stringify({ error: { code, message } })); process.exit(1); };
const [group, command] = args;
const option = (name) => args[args.indexOf(name) + 1];
if (group === "integration") { console.log(["claude", "codex", "grok"].map((kind) => `${kind}: current (fixture)`).join("\n")); process.exit(0); }
if (group === "pane" && command === "layout") ok({ layout: { panes: [{ pane_id: option("--pane"), rect: { width: 200, height: 50 } }] } });
if (group === "pane" && command === "get") state.panes[args[2]] ? ok({ pane: { pane_id: args[2] } }) : fail("pane_not_found", "pane is closed");
if (group === "pane" && command === "process-info") ok({ process_info: { foreground_processes: [] } });
if (group === "agent" && command === "list") {
  ok({ agents: Object.entries(state.panes).filter(([, pane]) => pane.agent).map(([pane_id, pane]) => ({ pane_id, agent: pane.agent.kind, name: pane.agent.name, agent_status: "idle" })) });
}
if (group === "pane" && command === "split") { const id = `w1:p${state.next++}`; state.panes[id] = {}; save(); ok({ pane: { pane_id: id } }); }
if (group === "agent" && command === "start") {
  const pane = state.panes[option("--pane")];
  if (!pane) fail("pane_not_found", "pane is closed");
  pane.agent = { kind: option("--kind"), name: args[2], argv: args.slice(args.indexOf("--") + 1) };
  save();
  ok({ agent: { pane_id: option("--pane") } });
}
if ((group === "tab" || group === "workspace") && command === "focus") ok({ focused: true });
fail("method_not_found", `fixture herdr does not handle: ${args.join(" ")}`);
JS
chmod +x "$fixture/herdr"

# A process that ignores the stop stands in for a stuck headless claude.
sleep 600 &
stuck=$!
trap 'kill "$stuck" 2>/dev/null || true' EXIT
# A process that has already exited stands in for headless codex and grok after their stop.
sh -c 'exit 0' &
gone=$!
wait "$gone" || true

"$TT" join "$TRY_ROOM" --agent human:try-operator --json >/dev/null
# Seed the workers and their recorded sessions through the built server store; nothing starts a server.
STUCK_PID="$stuck" GONE_PID="$gone" node --input-type=module - <<'JS'
const dist = process.env.TRY_CLONE + "/dist/";
const { prepareServerRoot } = await import(dist + "server/root.js");
const { ServerStore, serverDatabasePath } = await import(dist + "server/state.js");
const { createSystemProcessInspector } = await import(dist + "process-utils.js");
const fs = await import("node:fs");
const cwd = fs.realpathSync(process.env.TRY_ROOM);
const at = new Date().toISOString();
const stuck = Number(process.env.STUCK_PID);
const gone = Number(process.env.GONE_PID);
const stuckStart = createSystemProcessInspector().inspect(stuck)?.startTime;
if (!stuckStart) throw new Error("Cannot read the stand-in process start time.");
const store = new ServerStore(serverDatabasePath(prepareServerRoot(process.env.TALKING_STICK_DATA_DIR).dir));
try {
  const seed = (worker_id, harness, permissions, pid, started, session_id) => {
    store.addWorker({ worker_id, harness, cwd, env: [], permissions }, "human:try-operator", at);
    store.recordGeneration({ worker_id, generation: 1, pid, process_started_at: started, pgid: pid, session_id, state: "idle", started_at: at });
  };
  seed("room-codex", "codex", { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, gone, "Thu Jan  1 00:00:00 2026",
    "019a7c2e-1111-7222-8333-444455556666");
  seed("room-grok", "grok", { harness: "grok", mode: "default" }, gone, "Thu Jan  1 00:00:01 2026", "grok-acp-session-1");
  seed("room-claude", "claude", { harness: "claude", mode: "default" }, stuck, stuckStart, "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab");
} finally {
  store.close();
}
JS

panes() {
  env -u TMUX -u TMUX_PANE HOME="$fixture/home" PATH="$fixture/bin:$PATH" HERDR_BIN_PATH="$fixture/herdr" \
    HERDR_ENV=1 HERDR_PANE_ID=w1:p1 HERDR_WORKSPACE_ID=w1 \
    "$ROOMS" up --panes --agent human:try-operator --timeout 3s "$@"
}
echo "== rooms up --panes --print"
panes --print --text
echo
echo "== rooms up --panes"
status=0
panes --text || status=$?
echo "(exit status $status)"
echo
echo "== rooms up --panes again (inspects, opens nothing new)"
before=$(wc -l < "$fixture/herdr-calls.log")
panes --text || true
after_writes=$(tail -n +"$((before + 1))" "$fixture/herdr-calls.log" | grep -c -E '"(split|start)"' || true)
echo "New pane splits or agent starts on the rerun: $after_writes"
kill "$stuck" 2>/dev/null || true

cat <<'TEXT'

What to look for, in the output above and then in tt chat (which opens next):
- The preview lists the record and pane_handoff stop for each worker, "Pre-trust ... would mark" (or "already trusted"),
  and the pane commands: codex runs `resume --no-daemon 019a7c2e-...`, grok starts fresh.
- The run: codex "opened" with the join-window line; grok "opened" with "fresh: grok --resume is not
  proven ..."; claude "aborted" because its process never exited, naming tt server resume room-claude.
- The rerun opens no new pane ("New pane splits or agent starts on the rerun: 0").
- In chat: one line each, "codex moved from headless worker room-codex to pane w1:p2 (same session);
  not rejoined yet", the grok line with "fresh session", and "claude did not move ...".
- /who: room-codex and room-grok show "moved to pane ...", room-claude shows "moving to a pane".
Fail if claude got a pane, if codex's start line lacks its session id, if the rerun opened anything,
or if a worker or room outside this scratch directory appears.
TEXT
