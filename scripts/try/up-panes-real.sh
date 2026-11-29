#!/usr/bin/env bash
# The one check no fixture can make: does a REAL interactive Claude Code pane continue
# the conversation a REAL headless worker started? Run it inside tmux, as the operator:
#
#   scripts/try-pr <pr>@<sha> up-panes-real --no-chat
#
# It uses your real Claude sign-in for two short prompts. The room, the room data and
# the server are scratch; the live server and live rooms are not touched.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The up-panes-real scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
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
# The server's socket goes in the scratch directory too, never beside the live server's.
mkdir -p "$TRY_WORK/sock" && chmod 700 "$TRY_WORK/sock"
export TT_SERVER_SOCKET_DIR="$TRY_WORK/sock"

[ -n "${TMUX:-}" ] || { echo "Run this inside a tmux pane: the resumed session opens in a pane beside this one." >&2; exit 1; }
command -v claude >/dev/null || { echo "claude is not on PATH." >&2; exit 1; }

# The scratch build, called by path. PATH already starts with $TRY_WORK/bin, so the
# worker's own tt calls use this build as well.
TT="$TRY_WORK/bin/tt"
ROOMS="$TRY_WORK/bin/rooms"
room=$(pwd -P)
word="shroom-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
operator=human:try-lead
worker=try-claude

# A tmux pane takes its environment from the tmux session, not from this script. Without
# these the resumed agent's hooks and its `tt join` would go to the live data directory.
pane_env=(
  "TALKING_STICK_DATA_DIR=$TALKING_STICK_DATA_DIR"
  "TT_SERVER_STATE_DIR=$TT_SERVER_STATE_DIR"
  "TT_SERVER_SOCKET_DIR=$TT_SERVER_SOCKET_DIR"
  "TALKING_STICK_DISABLE_SKILL_SYNC=1"
  "TT_NO_AUTO_UPDATE=1"
  "TT_DISABLE_KEEPER_PROMPTS=1"
)

cat <<TEXT
This run is REAL in four places, and scratch everywhere else:
  1. It starts one headless Claude Code worker and later one Claude Code pane, on your Claude sign-in.
     Two short prompts are sent.
  2. Before the pane opens, the folder below is marked trusted for Claude in your real config:
       file: \${CLAUDE_CONFIG_DIR:-\$HOME}/.claude.json
       key:  projects["$room"].hasTrustDialogAccepted = true
     The cleanup at the end removes exactly that mark again.
  3. Claude Code keeps its own session files for that folder under ~/.claude/projects/. The cleanup
     prints the folder; removing it is up to you.
  4. Until the cleanup, this tmux session's environment carries six variables that point tt at the
     scratch data (${pane_env[*]%%=*}), so the new pane
     reports to the scratch room and not to your live rooms. Panes you open yourself in this tmux
     session meanwhile get them too. The cleanup puts back what was there before.
The server runs from the scratch build as an ordinary process of this script (not launchd), with
its state in $TRY_WORK/server and its socket in $TRY_WORK/sock. The agent in the new pane runs the
tt your shell finds first (your installed one) against the scratch data.
TEXT
echo

server_pid=""
session=""
saved_env=()
cleanup() {
  status=$?
  echo
  echo "Cleaning up:"
  for line in ${saved_env[@]+"${saved_env[@]}"}; do
    case "$line" in
      -*) tmux set-environment -u "${line#-}" 2>/dev/null || true ;;
      *) tmux set-environment "${line%%=*}" "${line#*=}" 2>/dev/null || true ;;
    esac
  done
  [ "${#saved_env[@]}" -eq 0 ] || echo "  - put this tmux session's environment back as it was"
  if [ -n "$session" ] && pgrep -f -- "--resume $session" >/dev/null 2>&1; then
    echo "  - the resumed Claude is STILL RUNNING; close its pane (type /exit in it), it was not stopped for you"
  fi
  "$TT" server stop "$worker" >/dev/null 2>&1 || true
  if [ -n "$server_pid" ] && kill -0 "$server_pid" 2>/dev/null; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
    echo "  - stopped the scratch server (pid $server_pid)"
  fi
  node --input-type=module - "$room" <<'JS' || echo "  - could not remove the trust mark; remove projects[\"$room\"] from your .claude.json by hand"
const { removeFolderTrust } = await import(process.env.TRY_CLONE + "/dist/folder-trust.js");
for (const entry of removeFolderTrust(["claude"], process.argv[2])) {
  console.log(`  - folder trust for claude: ${entry.status} (${entry.config_path ?? "no config file"})`);
}
JS
  slug=$(printf '%s' "$room" | sed 's/[^A-Za-z0-9]/-/g')
  if [ -d "$HOME/.claude/projects/$slug" ]; then
    echo "  - Claude Code's own session files for this folder remain: $HOME/.claude/projects/$slug"
    echo "    remove them with: rm -rf '$HOME/.claude/projects/$slug'"
  fi
  if node -e 'const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).projects ?? {};
      process.exit(Object.hasOwn(p, process.argv[2]) ? 0 : 1)' "${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json" "$room" 2>/dev/null; then
    echo "  - Claude Code keeps its own usage entry projects[\"$room\"] in .claude.json (no trust flag in it)."
    echo "    It is harmless; delete that key by hand with no Claude running if you want it gone."
  fi
  exit "$status"
}
trap cleanup EXIT

"$TT" join "$room" --agent "$operator" --json >/dev/null

echo "== Starting the scratch server and one real headless Claude worker"
"$TT" server run >"$TRY_WORK/server.log" 2>&1 &
server_pid=$!
"$TT" server add "$worker" --harness claude --cwd "$room" >/dev/null

# Wait for the worker's own agent to join the room.
agent=""
for _ in $(seq 1 90); do
  agent=$("$TT" state --json --agent "$operator" 2>/dev/null | node -e '
    let text = ""; process.stdin.on("data", (chunk) => text += chunk).on("end", () => {
      try {
        const member = JSON.parse(text).members.find((m) => m.agent_id.startsWith("claude:") && m.process_liveness !== "gone");
        process.stdout.write(member ? member.agent_id : "");
      } catch { /* not ready yet */ }
    });')
  [ -n "$agent" ] && break
  kill -0 "$server_pid" 2>/dev/null || { echo "The scratch server exited. Its log:" >&2; tail -20 "$TRY_WORK/server.log" >&2; exit 1; }
  sleep 2
done
[ -n "$agent" ] || { echo "The headless worker did not join within 3 minutes." >&2; "$TT" server status --agent "$operator" >&2 || true; exit 1; }
echo "Headless worker joined as $agent."

echo "== Telling the headless session a word to remember: $word"
before=$("$TT" msg recv --after 0 --target any --json --agent "$operator" 2>/dev/null | wc -l | tr -d ' ')
printf 'Remember this word for later: %s. Reply to me with the single word OK and nothing else.\n' "$word" |
  "$TT" msg send "$agent" --stdin --agent "$operator" --json >/dev/null
replied=""
for _ in $(seq 1 90); do
  replied=$("$TT" msg recv --after 0 --target any --json --agent "$operator" 2>/dev/null | node -e '
    const from = process.argv[1]; let text = "";
    process.stdin.on("data", (chunk) => text += chunk).on("end", () => {
      const hit = text.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .find((event) => event && event.event_type === "message_sent" && event.from_agent_id === from);
      process.stdout.write(hit ? String(hit.payload?.body ?? "").trim().slice(0, 80) : "");
    });' "$agent")
  [ -n "$replied" ] && break
  sleep 2
done
[ -n "$replied" ] || { echo "The headless worker did not reply within 3 minutes (messages before: $before)." >&2; exit 1; }
echo "The headless worker replied: $replied"
session=$("$TT" server status --json --agent "$operator" | node -e '
  let text = ""; process.stdin.on("data", (chunk) => text += chunk).on("end", () => {
    const worker = JSON.parse(text).workers.find((w) => w.worker_id === process.argv[1]);
    process.stdout.write(worker?.generation?.session_id ?? "");
  });' "$worker")
echo "Its session id: ${session:-unknown}"
echo

for entry in "${pane_env[@]}"; do
  name=${entry%%=*}
  if previous=$(tmux show-environment "$name" 2>/dev/null) && [ "${previous#-}" = "$previous" ]; then
    saved_env+=("$previous")
  else
    saved_env+=("-$name")
  fi
  tmux set-environment "$name" "${entry#*=}"
done

echo "== rooms up --panes --print"
"$ROOMS" up --panes --print --text --agent "$operator" || true
echo
echo "== rooms up --panes"
set +e
"$ROOMS" up --panes --text --agent "$operator" --timeout 120s
handoff=$?
set -e
echo "(exit status $handoff)"
echo

cat <<TEXT
What to look for:
  - Above: "claude [$worker]: joined", with "resume" and the session id ${session:-<id>},
    and "folder trust: marked". ("opened" in place of "joined" means the pane's agent did not
    rejoin the scratch room within two minutes; read the pane to see why.)
  - A new pane beside this one running Claude Code. It must NOT show a folder trust prompt.
  - In that pane, type:   What word did I ask you to remember?
    The answer must be:   $word
    That answer is the proof: the pane continued the headless worker's conversation.
  - In another terminal, 'tt server status' for the live server is unchanged; this run never touched it.
Fail if:
  - the pane starts a new conversation (it does not know the word), a trust prompt appears,
    a second Claude appears for this room, or the headless worker is still running after the handoff.
TEXT
echo
if [ -t 0 ]; then
  printf 'Close the Claude pane (type /exit in it), then press Enter here to clean up. '
  read -r _
fi
