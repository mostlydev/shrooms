#!/usr/bin/env bash
# Rehearse reopening without starting a real harness or server.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The reopen scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "The reopen scenario needs the isolated paths from scripts/try-pr." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

tt join --agent human:fixture --json >/dev/null

# Use a separate tmux server and a stand-in that deliberately never joins.
# The ordinary launcher writes the launch record for the real pane.
fixture="$TRY_WORK/room-up"
socket="$fixture/socket"
mkdir -p "$fixture/bin" "$fixture/home/.claude/skills/rooms"
printf '# Fixture rooms skill\n' > "$fixture/home/.claude/skills/rooms/SKILL.md"
printf '#!/bin/sh\nexec sleep 120\n' > "$fixture/bin/claude"
chmod +x "$fixture/bin/claude"
printf 'set-option -g default-shell /bin/bash\nset-option -g default-command "exec /bin/bash --noprofile --norc"\n' > "$fixture/tmux.conf"
fixture_tmux() {
  env -u TMUX -u TMUX_PANE HOME="$fixture/home" PATH="$fixture/bin:$PATH" \
    tmux -S "$socket" -f "$fixture/tmux.conf" "$@"
}
trap 'fixture_tmux kill-server >/dev/null 2>&1 || true' EXIT
node_bin=$(node -p process.execPath)
anchor=$(fixture_tmux new-session -d -x 120 -y 40 -P -F '#{pane_id}')
fixture_up() {
  env -u HERDR_ENV -u HERDR_PANE_ID -u TMUX_BIN_PATH HOME="$fixture/home" PATH="$fixture/bin:$PATH" \
    TMUX="$socket,0,0" TMUX_PANE="$anchor" TT_NO_AUTO_UPDATE=1 \
    "$node_bin" "$TRY_CLONE/dist/cli.js" up --agents claude --timeout 250ms --agent human:fixture --json
}
expect_pending_pane() {
  local status=0
  fixture_up > "$1" 2>"$1.stderr" || status=$?
  if [ "$status" -ne 1 ] || [ ! -s "$1" ]; then
    cat "$1.stderr" >&2
    return 1
  fi
  node -e '
    const result = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    if (result.status !== "partial" || !result.agents[0]?.pane_id) process.exit(1);
    console.log(result.agents[0].pane_id);
  ' "$1"
}

first=$(expect_pending_pane "$fixture/first.json")
rooms down --timeout 0s --agent human:fixture --json >/dev/null
second=$(expect_pending_pane "$fixture/recovered.json")
test "$first" != "$second"
fixture_tmux display-message -pt "$first" '#{pane_id}' | grep -Fx "$first" >/dev/null
expect_notice="Earlier claude pane $first has no live room member."
grep -F "$expect_notice" "$fixture/recovered.json" >/dev/null
tt room brief --json | node -e '
  const { shutdown } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (shutdown?.phase !== "reopened") process.exit(1);
'
printf 'rooms up reopened the room and opened pane %s. %s\n' "$second" "$expect_notice"

# Down again so the terminal test starts with the /up action available.
rooms down --timeout 0s --agent human:fixture --json >/dev/null

cat <<'TEXT'
The fixture recovered a down room with an unjoined pane using one rooms up.
Both panes were for Claude. The notice names the earlier pane you would close.
If that earlier agent joins before you close it, both agents can be room members.
Look for “Room is down · /up to reopen · /who for the stop summary” and the Down footer.
Enter /rooms up to see “Type /up to reopen this room.” Then enter /up.
Look for “Room reopened” in the same transcript. The Down footer should clear.
Fail if chat switches rooms, the Down footer stays, or “Room reopened” is missing.
TEXT
