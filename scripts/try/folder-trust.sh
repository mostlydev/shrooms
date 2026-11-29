#!/usr/bin/env bash
# Verify folder pre-trust in isolated fixture configs (default, safe for cold runs)
# or with real Claude and Codex panes in a throwaway /tmp folder (ROOMS_TRY_REAL_TRUST=1).
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The folder-trust scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "The folder-trust scenario needs the isolated paths from scripts/try-pr." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

node_bin=$(node -p process.execPath)
real_room=$(cd "$TRY_ROOM" && pwd -P)

# ---------------------------------------------------------------------------
# Operator real-harness acceptance mode (opt-in only; never run by agents)
# ---------------------------------------------------------------------------
if [ "${ROOMS_TRY_REAL_TRUST:-0}" = "1" ]; then
  if [ -z "${TMUX:-}" ] && [ -z "${HERDR_ENV:-}" ]; then
    echo "ROOMS_TRY_REAL_TRUST=1 requires running inside a tmux pane (scripts/try-pr strips HERDR_* markers)." >&2
    exit 1
  fi

  undo_cmd="node --input-type=module -e 'import { removeFolderTrust } from \"file://$TRY_CLONE/dist/index.js\"; console.log(JSON.stringify(removeFolderTrust([\"claude\", \"codex\"], \"$real_room\"), null, 2));'"

  echo "Real-harness folder-trust acceptance run (operator only):"
  echo "  Throwaway folder: $real_room"
  echo "  This temporarily adds ONLY $real_room to your real Claude (~/.claude.json) and Codex (\${CODEX_HOME:-~/.codex}/config.toml) configs,"
  echo "  opens real panes in a new tab, and removes ONLY that exact key on exit or interruption."
  echo

  cleanup_real_trust() {
    echo
    echo "Teardown: removing ONLY $real_room from Claude and Codex configs..."
    if ! "$node_bin" --input-type=module -e '
      import { pathToFileURL } from "node:url";
      const mod = await import(pathToFileURL(process.env.TRY_CLONE + "/dist/index.js").href);
      const removed = mod.removeFolderTrust(["claude", "codex"], process.argv[1]);
      for (const entry of removed) {
        console.log(`  ${entry.agent}: ${entry.status} — ${entry.detail}`);
      }
      if (removed.some((e) => e.status === "failed")) process.exit(1);
    ' "$real_room"; then
      echo "Teardown failed. Run this exact one-line undo command:" >&2
      echo "  $undo_cmd" >&2
      return 1
    fi
  }
  trap cleanup_real_trust EXIT INT TERM

  echo "Preview (writes nothing):"
  "$TRY_WORK/bin/rooms" up --agents claude,codex --new-tab --print --text
  echo
  echo "Launching real Claude and Codex panes in $real_room (verify they join without a folder-trust prompt):"
  "$TRY_WORK/bin/rooms" up --agents claude,codex --new-tab --timeout 120s --text
  exit 0
fi

# ---------------------------------------------------------------------------
# Default isolated cold-run mode (fake HOME + fake configs + private tmux)
# Never touches real user configs or starts real harnesses.
# ---------------------------------------------------------------------------
fixture="$TRY_WORK/folder-trust"
socket="$fixture/socket"
fake_home="$fixture/home"
mkdir -p "$fixture/bin" \
  "$fake_home/.claude/skills/rooms" \
  "$fake_home/.agents/skills/rooms" \
  "$fake_home/.gemini/config/skills/rooms" \
  "$fake_home/.codex" \
  "$fake_home/.grok" \
  "$fake_home/.gemini/antigravity-cli" \
  "$TRY_WORK/untrusted-room" \
  "$TRY_WORK/invite-room"

untrusted_room=$(cd "$TRY_WORK/untrusted-room" && pwd -P)
invite_room=$(cd "$TRY_WORK/invite-room" && pwd -P)

printf '# Fixture rooms skill\n' > "$fake_home/.claude/skills/rooms/SKILL.md"
printf '# Fixture rooms skill\n' > "$fake_home/.agents/skills/rooms/SKILL.md"
printf '# Fixture rooms skill\n' > "$fake_home/.gemini/config/skills/rooms/SKILL.md"

for bin_name in claude codex grok agy opencode; do
  if [ "$bin_name" = "codex" ]; then
    cat > "$fixture/bin/codex-body.sh" <<'SH'
if [ -n "${TT_INVITE_ID:-}" ]; then
  env -u CLAUDECODE -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID -u GROK_SESSION_ID -u OPENCODE \
    CODEX_THREAD_ID="fixture-codex-invite-1" tt join --json >/dev/null 2>&1 || true
fi
sleep 120
SH
    printf '#!/usr/bin/env bash\nexec -a codex /bin/bash "%s/bin/codex-body.sh" "$@"\n' "$fixture" > "$fixture/bin/$bin_name"
  else
    printf '#!/bin/sh\nexec sleep 120\n' > "$fixture/bin/$bin_name"
  fi
  chmod +x "$fixture/bin/$bin_name"
done

# Pre-seed realistic existing user configs with comments, other projects, and one explicit distrust entry.
cat > "$fake_home/.claude.json" <<'JSON'
{
  "numStartups": 17,
  "projects": {
    "/existing/project": {
      "hasTrustDialogAccepted": true
    }
  }
}
JSON

cat > "$fake_home/.codex/config.toml" <<EOF
# Existing Codex config comment
approval_policy = "never"
sandbox_mode = "danger-full-access"

[projects."$untrusted_room"]
trust_level = "untrusted"
EOF

cat > "$fake_home/.grok/trusted_folders.toml" <<'TOML'
# Existing Grok folder trust comment
[folders."/existing/grok-project"]
trusted = true
decided_at = 1700000000
TOML

cat > "$fake_home/.gemini/antigravity-cli/settings.json" <<'JSON'
{
  "toolPermission": "always-proceed",
  "trustedWorkspaces": [
    "/existing/workspace"
  ]
}
JSON

printf 'set-option -g default-shell /bin/bash\nset-option -g default-command "exec /bin/bash --noprofile --norc"\n' > "$fixture/tmux.conf"
fixture_tmux() {
  env -u TMUX -u TMUX_PANE -u CLAUDE_CONFIG_DIR -u CODEX_HOME -u GROK_HOME \
    HOME="$fake_home" PATH="$fixture/bin:$PATH" \
    tmux -S "$socket" -f "$fixture/tmux.conf" "$@"
}
trap 'fixture_tmux kill-server >/dev/null 2>&1 || true' EXIT
anchor=$(fixture_tmux new-session -d -x 120 -y 40 -P -F '#{pane_id}')

run_fixture_tt() {
  env -u HERDR_ENV -u HERDR_PANE_ID -u TMUX_BIN_PATH -u CLAUDE_CONFIG_DIR -u CODEX_HOME -u GROK_HOME \
    HOME="$fake_home" PATH="$fixture/bin:$PATH" \
    TMUX="$socket,0,0" TMUX_PANE="$anchor" TT_NO_AUTO_UPDATE=1 \
    "$node_bin" "$TRY_CLONE/dist/cli.js" "$@"
}

echo "=== 1. Preview: rooms up --agents claude,codex,grok,agy,opencode --print ==="
before_claude=$(cat "$fake_home/.claude.json")
before_codex=$(cat "$fake_home/.codex/config.toml")
before_grok=$(cat "$fake_home/.grok/trusted_folders.toml")
before_agy=$(cat "$fake_home/.gemini/antigravity-cli/settings.json")

run_fixture_tt up --agents claude,codex,grok,agy,opencode --print --text --agent human:fixture

# Verify --print made zero writes.
test "$(cat "$fake_home/.claude.json")" = "$before_claude"
test "$(cat "$fake_home/.codex/config.toml")" = "$before_codex"
test "$(cat "$fake_home/.grok/trusted_folders.toml")" = "$before_grok"
test "$(cat "$fake_home/.gemini/antigravity-cli/settings.json")" = "$before_agy"
echo "(verified: --print wrote zero files)"
echo

echo "=== 2. Pane launch: rooms up --agents claude,codex,grok,agy,opencode ==="
up_out="$fixture/up.out"
run_fixture_tt up --agents claude,codex,grok,agy,opencode --timeout 250ms --text --agent human:fixture >"$up_out" 2>"$up_out.err" || true
grep -E 'Marked |Undo:|Preserved|Could not' "$up_out"
echo

# Verify exact folder marked in all 4 configs, comments/keys preserved, no .shrooms.bak files left behind.
"$node_bin" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const home = process.argv[1];
  const folder = process.argv[2];

  const claude = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
  if (claude.numStartups !== 17 || claude.projects["/existing/project"]?.hasTrustDialogAccepted !== true) process.exit(1);
  if (claude.projects[folder]?.hasTrustDialogAccepted !== true) process.exit(1);

  const codex = fs.readFileSync(path.join(home, ".codex/config.toml"), "utf8");
  if (!codex.includes("# Existing Codex config comment") || !codex.includes(`[projects."${folder}"]\ntrust_level = "trusted"`)) process.exit(1);

  const grok = fs.readFileSync(path.join(home, ".grok/trusted_folders.toml"), "utf8");
  if (!grok.includes("# Existing Grok folder trust comment") || !grok.includes(`[folders."${folder}"]\ntrusted = true\ndecided_at = `)) process.exit(1);

  const agy = JSON.parse(fs.readFileSync(path.join(home, ".gemini/antigravity-cli/settings.json"), "utf8"));
  if (agy.toolPermission !== "always-proceed" || !agy.trustedWorkspaces.includes("/existing/workspace") || !agy.trustedWorkspaces.includes(folder)) process.exit(1);

  for (const dir of [home, path.join(home, ".codex"), path.join(home, ".grok"), path.join(home, ".gemini/antigravity-cli")]) {
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes(".shrooms.") || f.endsWith(".tmp"));
    if (leftovers.length > 0) {
      console.error("Leftover files in", dir, leftovers);
      process.exit(1);
    }
  }
' "$fake_home" "$real_room"
echo "(verified: all 4 configs updated cleanly, comments/keys preserved, zero leftover backups/locks/temps)"
echo

echo "=== 3. Explicit distrust preserved in untrusted folder ==="
untrusted_out="$fixture/untrusted.out"
run_fixture_tt up --path "$untrusted_room" --agents codex --timeout 250ms --text --agent human:fixture >"$untrusted_out" 2>"$untrusted_out.err" || true
grep -F 'Preserved existing untrusted setting for codex' "$untrusted_out"
grep -F 'trust_level = "untrusted"' "$fake_home/.codex/config.toml" >/dev/null
echo

echo "=== 4. rooms invite codex --pane preview and launch ==="
invite_room_id=$(cd "$invite_room" && tt join --agent human:fixture --json | "$node_bin" -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).room_id)')
run_fixture_tt invite codex --pane --in "$invite_room_id" --print --text --agent human:fixture | grep -E 'Invite preview|Folder trust:|would mark'
invite_out="$fixture/invite.out"
run_fixture_tt invite codex --pane --in "$invite_room_id" --text --agent human:fixture >"$invite_out" 2>"$invite_out.err" || true
grep -E 'Marked |Undo:' "$invite_out"
echo

echo "=== 5. Exact single-key undo restores prior config state ==="
HOME="$fake_home" "$node_bin" --input-type=module -e '
  import fs from "node:fs";
  import path from "node:path";
  import { pathToFileURL } from "node:url";
  const mod = await import(pathToFileURL(process.env.TRY_CLONE + "/dist/index.js").href);
  const home = process.argv[1];
  const folder = process.argv[2];
  const removed = mod.removeFolderTrust(["claude", "codex", "grok", "antigravity"], folder, { homeDir: home, env: { HOME: home } });
  for (const entry of removed) {
    console.log(`  ${entry.agent}: ${entry.status}`);
    if (entry.status !== "removed") process.exit(1);
  }
  const claude = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
  if (claude.projects[folder] || claude.projects["/existing/project"]?.hasTrustDialogAccepted !== true) process.exit(1);
  const codex = fs.readFileSync(path.join(home, ".codex/config.toml"), "utf8");
  if (codex.includes(folder) || !codex.includes("# Existing Codex config comment")) process.exit(1);
  const grok = fs.readFileSync(path.join(home, ".grok/trusted_folders.toml"), "utf8");
  if (grok.includes(folder) || !grok.includes("# Existing Grok folder trust comment")) process.exit(1);
  const agy = JSON.parse(fs.readFileSync(path.join(home, ".gemini/antigravity-cli/settings.json"), "utf8"));
  if (agy.trustedWorkspaces.includes(folder) || !agy.trustedWorkspaces.includes("/existing/workspace")) process.exit(1);
' "$fake_home" "$real_room"
echo "(verified: exact single-key removal restored all 4 configs cleanly)"
echo

cat <<'TEXT'
Cold-run verification complete (isolated fixture configs only; real user configs untouched).
Only a real-harness operator run (ROOMS_TRY_REAL_TRUST=1 scripts/try-pr <pr>@<sha> folder-trust --no-chat)
can confirm that real Claude Code and Codex panes bypass their interactive first-time folder-trust prompts.
TEXT
