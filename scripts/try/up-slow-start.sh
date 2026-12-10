#!/usr/bin/env bash
# Rehearse rooms up opening chat before a slow agent start returns (#502).
# Fake Herdr and stand-in agents only. No real agent, Herdr, tmux pane or server starts.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The join-wait scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "The join-wait scenario needs the isolated paths from scripts/try-pr." >&2; exit 1
fi
if [ ! -t 0 ] || [ ! -t 1 ]; then
  echo "Run this scenario in a terminal: rooms up only hands over to chat there." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
# Once pane launches mark folder trust, the harness configs are found through HOME
# and these variables. An agent's shell exports some of them; clear them so nothing
# this scenario does can reach a real harness config.
unset CLAUDE_CONFIG_DIR CODEX_HOME GROK_HOME

fixture="$TRY_WORK/up-slow-start"
state="$fixture/herdr-state.json"
mkdir -p "$fixture/bin" "$fixture/no-ps" "$fixture/home/.claude/skills/rooms" \
  "$fixture/home/.agents/skills/rooms" "$fixture/home/.gemini/config/skills/rooms"
for skill in .claude/skills/rooms .agents/skills/rooms .gemini/config/skills/rooms; do
  printf '# Fixture rooms skill\n' > "$fixture/home/$skill/SKILL.md"
done
# Launch preflight looks for these on PATH. The fake Herdr never runs them.
for name in agy claude codex; do
  printf '#!/bin/sh\necho "fixture %s must not run" >&2\nexit 1\n' "$name" > "$fixture/bin/$name"
  chmod +x "$fixture/bin/$name"
done
# Stands in for a shell where process details cannot be read, so the agy
# join records no process start time.
printf '#!/bin/sh\nexit 1\n' > "$fixture/no-ps/ps"
chmod +x "$fixture/no-ps/ps"

# A stand-in agent: joins the pinned room with its harness markers (or never
# joins), then stays alive as the pane's foreground process.
cat > "$fixture/agent.sh" <<'AGENT'
#!/bin/sh
kind=$1 session=$2
# Wait until the fake Herdr has exited so the ancestry walk stops here.
sleep 1
case "$kind" in
  claude) CLAUDECODE=1 CLAUDE_CODE_SESSION_ID="$session" "$TRY_WORK/bin/tt" join --json >/dev/null 2>&1 ;;
  codex) CODEX_THREAD_ID="$session" "$TRY_WORK/bin/tt" join --json >/dev/null 2>&1 ;;
  agy) PATH="$FIXTURE/no-ps:$PATH" ANTIGRAVITY_CONVERSATION_ID="$session" "$TRY_WORK/bin/tt" join --json >/dev/null 2>&1 ;;
  *) ;;
esac
exec sleep 600
AGENT
chmod +x "$fixture/agent.sh"

# The subset of the Herdr CLI that rooms up calls, backed by a JSON file.
cat > "$fixture/herdr.mjs" <<'HERDR'
import fs from "node:fs";
import { spawn } from "node:child_process";
const [statePath, ...args] = process.argv.slice(2);
// rooms up starts the agents at the same moment, so several copies of this
// script run at once. Writes replace the file in one rename, and a change is
// read, applied and written under a lock, so no copy sees or leaves a torn file.
const load = () => fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8"))
  : { next: 2, panes: { "w1:p1": { env: {} } } };
let state = load();
const save = () => {
  const temp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2));
  fs.renameSync(temp, statePath);
};
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const change = (apply) => {
  const lock = `${statePath}.lock`;
  for (let attempt = 0; ; attempt++) {
    try { fs.mkdirSync(lock); break; } catch (error) {
      if (error.code !== "EEXIST" || attempt > 400) throw error;
      wait(10);
    }
  }
  try {
    state = load();
    const result = apply();
    save();
    return result;
  } finally { fs.rmdirSync(lock); }
};
const ok = (result) => { process.stdout.write(JSON.stringify({ result })); process.exit(0); };
const option = (name) => args[args.indexOf(name) + 1];
const [group, command] = args;
if (group === "integration" && command === "status") {
  process.stdout.write(["claude", "codex", "antigravity-cli"].map((kind) => `${kind}: current (v1) (fixture)`).join("\n"));
  process.exit(0);
}
if (group === "pane" && command === "layout") ok({ layout: { panes: [{ pane_id: option("--pane"), rect: { width: 200, height: 50 } }] } });
if (group === "pane" && command === "get") {
  if (!state.panes[args[2]]) { process.stderr.write(JSON.stringify({ error: { code: "pane_not_found", message: "pane is closed" } })); process.exit(1); }
  ok({ pane: { pane_id: args[2] } });
}
if (group === "agent" && command === "list") {
  ok({ agents: Object.entries(state.panes).filter(([, pane]) => pane.agent).map(([id, pane]) => ({
    pane_id: id, agent: pane.agent.kind, name: pane.agent.name,
    agent_session: { kind: "id", value: pane.agent.session }, agent_status: "idle" })) });
}
if (group === "pane" && command === "process-info") {
  const agent = state.panes[option("--pane")]?.agent;
  ok({ process_info: { foreground_processes: agent ? [{ pid: agent.pid, argv0: agent.kind }] : [] } });
}
if (group === "pane" && command === "split") {
  const env = {};
  args.forEach((arg, index) => { if (arg === "--env") { const [key, ...value] = args[index + 1].split("="); env[key] = value.join("="); } });
  const id = change(() => {
    const next = `w1:p${state.next++}`;
    state.panes[next] = { env, cwd: option("--cwd") };
    return next;
  });
  ok({ pane: { pane_id: id } });
}
if (group === "agent" && command === "start") {
  const pane = state.panes[option("--pane")];
  const kind = option("--kind");
  // One agent stays inside start long enough that the composer must already be open.
  if (kind === "codex") wait(8000);
  const session = `fixture-${kind}-${Date.now()}`;
  const child = spawn("/bin/sh", [process.env.FIXTURE + "/agent.sh", kind, session], {
    cwd: pane.cwd, env: { ...process.env, ...pane.env }, detached: true, stdio: "ignore" });
  child.unref();
  change(() => { state.panes[option("--pane")].agent = { kind, name: args[2], session, pid: child.pid }; });
  ok({ agent: { pane_id: option("--pane") } });
}
process.stderr.write(JSON.stringify({ error: { code: "method_not_found", message: `fixture herdr: ${args.join(" ")}` } }));
process.exit(1);
HERDR
node_bin=$(node -p process.execPath)
printf '#!/bin/sh\nexec "%s" "%s" "%s" "$@"\n' "$node_bin" "$fixture/herdr.mjs" "$state" > "$fixture/bin/herdr"
chmod +x "$fixture/bin/herdr"

cleanup_agents() {
  [ -f "$state" ] || return 0
  node -e '
    const state = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    for (const pane of Object.values(state.panes)) if (pane.agent) { try { process.kill(pane.agent.pid); } catch {} }
  ' "$state"
}
trap cleanup_agents EXIT

cat <<'TEXT'
This runs rooms up --agents claude,codex in this terminal with a fake Herdr.
codex's start call waits 8 seconds. claude starts immediately. Both then join.

What to look for:
  - The chat composer is ready within about a second, before those 8 seconds are up.
  - Type a short message as soon as the composer appears. It must be accepted while codex is still starting.
  - A codex line (started, confirmed, or still starting) appears in the transcript after the delay, not before you could type.
Fail if the composer stays closed until codex's start returns, or if the typed message is refused.
Type /quit after the codex line appears.

TEXT
read -r -p "Press Enter to start rooms up. " _

started=$(date +%s)
status=0
env HOME="$fixture/home" PATH="$fixture/bin:$PATH" FIXTURE="$fixture" HERDR_BIN_PATH="$fixture/bin/herdr" \
  HERDR_ENV=1 HERDR_PANE_ID=w1:p1 HERDR_TAB_ID=w1:t1 HERDR_WORKSPACE_ID=w1 TT_NO_AUTO_UPDATE=1 \
  "$TRY_WORK/bin/rooms" up --agents claude,codex --text || status=$?
elapsed=$(( $(date +%s) - started ))

record=$(ls "$TALKING_STICK_DATA_DIR"/launches/*.json 2>/dev/null | head -n 1)
summary=$(node -e '
  const ok = new Set(["started", "confirmed", "joined_unverified"]);
  const record = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const states = ["claude", "codex"].map((agent) => `${agent}=${record.agents[agent]?.state}`);
  console.log(states.join(" "));
  if (!ok.has(record.agents.claude?.state) || !ok.has(record.agents.codex?.state)) process.exitCode = 2;
' "$record")
echo
echo "rooms up exited with $status after chat closed ($elapsed s in total). Launch record: $summary"
if [ "$status" -eq 0 ] && [ "${summary#*claude=}" != "$summary" ] && [ "${summary#*codex=}" != "$summary" ]; then
  case "$summary" in
    *claude=failed*|*claude=ambiguous*|*codex=failed*|*codex=ambiguous*) echo "FAIL: a start failed. Expected both agents to settle." ;;
    *) echo "PASS: chat opened during the slow start, and both agents settled." ;;
  esac
else
  echo "FAIL: expected exit 0 and a claude and codex launch state."
fi
