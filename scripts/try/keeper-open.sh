#!/usr/bin/env bash
# Check `rooms keeper open` without opening any desktop app.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The keeper-open scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] || [ "$TRY_ROOM" != "$TRY_WORK/room" ]; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi

# A scratch home, so the keepers folder is never the real one, and the
# launcher switched off, so no run of this scenario brings an app forward.
export HOME="$TRY_WORK/home"
export TT_DISABLE_KEEPER_OPEN=1
mkdir -p "$HOME"
folder="$HOME/.local/share/rooms-keepers"

fail() { echo "FAIL: $1" >&2; exit 1; }
refused() { # refused <expected text> <args...>
  local want="$1" out; shift
  if out="$(rooms keeper open "$@" 2>&1)"; then fail "rooms keeper open $* was not refused"; fi
  case "$out" in *"$want"*) ;; *) fail "rooms keeper open $* said: $out" ;; esac
}

printed="$(rooms keeper open Probe-Keeper --print --json)"
PRINTED="$printed" FOLDER="$folder" node -e '
  const plan = JSON.parse(process.env.PRINTED);
  const line = "Use the rooms-keeper skill. Run: rooms keeper register probe-keeper";
  const want = "claude://code/new?folder=" + encodeURIComponent(process.env.FOLDER) + "&q=" + encodeURIComponent(line);
  if (plan.alias !== "probe-keeper" || plan.harness !== "claude" || plan.opened !== false ||
      plan.folder !== process.env.FOLDER || plan.line !== line || plan.url !== want) {
    console.error("FAIL: unexpected plan " + process.env.PRINTED); process.exit(1);
  }'
codex_url="$(rooms keeper open probe-keeper --harness codex --print --json | node -e 'process.stdin.on("data", d => console.log(JSON.parse(d).url))')"
case "$codex_url" in "codex://new?path="*"&prompt=Use%20the%20rooms-keeper%20skill."*) ;; *) fail "unexpected Codex link $codex_url" ;; esac
[ ! -e "$folder" ] || fail "--print created $folder"

refused "keeper alias of up to 48" 'bad name' --print
refused "keeper alias of up to 48" 'a&q=x' --print
refused "no keeper inbox yet" probe-keeper --harness agy --print
refused "Choose one of claude, codex" probe-keeper --harness grok --print
refused "takes no --in" probe-keeper --in "$TRY_ROOM" --print
refused "Unknown option --folder" probe-keeper --folder /tmp/elsewhere --print

node --input-type=module - <<'JS'
import path from "node:path";
import { pathToFileURL } from "node:url";
const { TalkingStickService } = await import(pathToFileURL(path.join(process.env.TRY_CLONE, "dist/index.js")).href);
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR, hostId: "fixture-host",
  processLivenessChecker: () => "alive" });
try {
  service.registerKeeper({ alias: "taken-keeper", agent_id: "codex:fixture-keeper", endpoint: {
    transport: "codex_queue", address: "fixture-keeper", secret: null, harness_session_id: "harness:fixture-keeper",
    host_id: "fixture-host", pid: 4242, process_started_at: "exact start" } });
} finally {
  service.close();
}
JS
refused "already registered" taken-keeper --print

# Without --print: an operator shell gets the line to paste, because the
# launcher is off here. Run from inside an agent session it is refused.
if out="$(rooms keeper open probe-keeper --text 2>&1)"; then
  case "$out" in
    *"disabled by TT_DISABLE_KEEPER_OPEN"*"rooms keeper register probe-keeper"*) echo "Operator shell: fell back to the line to paste." ;;
    *) fail "unexpected output: $out" ;;
  esac
else
  case "$out" in
    *"not inside an agent session"*) echo "Agent session: opening was refused, as it should be." ;;
    *) fail "unexpected refusal: $out" ;;
  esac
fi
[ ! -e "$folder" ] || fail "a run with the launcher off created $folder"
[ "$(rooms keeper list --json | node -e 'process.stdin.on("data", d => console.log(JSON.parse(d).keepers.length))')" = "1" ] ||
  fail "keeper open registered an inbox"

cat <<'TEXT'
PASS keeper-open: link, folder, line, refusals and fallback checked. No app was opened.
Operator acceptance, in a real macOS desktop session and not part of this scenario: run
rooms keeper open <new-name>, press Enter in the session that opens, then check rooms keeper list.
TEXT
