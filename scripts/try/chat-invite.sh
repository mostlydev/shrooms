#!/usr/bin/env bash
# Run the real chat UI against scratch storage and an in-memory pane host.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"
case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "Chat invite needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Chat invite needs the isolated paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

fixture="$TRY_WORK/chat-invite"
mkdir -p "$fixture/bin" "$fixture/home/.claude/skills/rooms" "$fixture/home/.agents/skills/rooms"
printf '# Scratch rooms skill\n' > "$fixture/home/.claude/skills/rooms/SKILL.md"
printf '# Scratch rooms skill\n' > "$fixture/home/.agents/skills/rooms/SKILL.md"
for harness in claude codex tt; do
  printf '#!/bin/sh\nexit 99\n' > "$fixture/bin/$harness"
  chmod +x "$fixture/bin/$harness"
done

# Reuse the launch tests' fake host. It creates pane and process records in
# memory, so even launching from a real Herdr pane cannot reach that host.
node_bin="$(cd "$TRY_CLONE" && node -p process.execPath)"
"$node_bin" - "$TRY_CLONE" "$fixture/fake-herdr.mjs" <<'JS'
const fs = require("node:fs");
const [clone, output] = process.argv.slice(2);
const ts = require(clone + "/node_modules/typescript");
const source = fs.readFileSync(clone + "/tests/fixtures/fake-herdr.ts", "utf8");
fs.writeFileSync(output, ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText);
JS

cat > "$fixture/chat.mjs" <<'JS'
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeHerdr } from "./fake-herdr.mjs";

const { TalkingStickService, TalkingStickCommands } = await import(process.env.TRY_CLONE + "/dist/index.js");
const { chatTerminalCapable, createChatIdentity, runChatConsole } = await import(process.env.TRY_CLONE + "/dist/cli/chat.js");
const fixture = path.dirname(fileURLToPath(import.meta.url));
const cwd = process.env.TRY_ROOM;
const home = path.join(fixture, "home");
const host = new FakeHerdr();
const service = new TalkingStickService({ processLivenessChecker: () => "alive" });
const commands = new TalkingStickCommands(service);
const runtime = { commands, close: () => commands.close() };
const terminal = chatTerminalCapable(process.stdin, process.stdout, process.env);

try {
  await runChatConsole({
    runtime, identity: createChatIdentity("human:try-lead"), context_path: cwd,
    input: process.stdin, output: process.stdout, terminal, color: terminal,
    inline: true, mouse: false, history: 10, show_turn_events: false, poll_ms: 50,
    inviteOptions: {
      homeDir: home,
      env: {
        HOME: home, PATH: path.join(fixture, "bin"), HERDR_ENV: "1", HERDR_PANE_ID: host.callerPane,
        HERDR_TAB_ID: "w1:t1", HERDR_WORKSPACE_ID: "w1",
        TALKING_STICK_DATA_DIR: process.env.TALKING_STICK_DATA_DIR,
        TT_SERVER_STATE_DIR: process.env.TT_SERVER_STATE_DIR
      },
      runner: host.runner,
      readStartTime: (pid) => host.startTimes.get(pid) ?? null,
      joinTimeoutMs: 1_000,
      startRunner: async (args) => {
        const response = host.runner(args);
        if (args[0] !== "agent" || args[1] !== "start") return response;
        const pane = args[args.indexOf("--pane") + 1];
        const member = host.members().find((member) => member.harness_pid === host.panes.get(pane).agent.pid);
        const roomId = commands.peekRoomForPath({ context_path: cwd }).room.room_id;
        const invite = commands.listRoomInvites({ room_id: roomId }).find((row) => row.harness === member.harness_name
          || (row.harness === "claude" && member.harness_name === "claude-code"));
        commands.joinPath({
          agent_id: member.agent_id,
          process_metadata: { ...member, host_id: os.hostname(), pid: member.harness_pid, session_kind: "harness_cli" }
        }, { context_path: cwd, room_id: roomId, invite_id: invite.invite_id });
        return response;
      }
    }
  });
} finally {
  runtime.close();
}
JS

# The runner invokes "tt chat" after seeding. Only intercept the scratch
# wrapper's chat command. Other scratch commands still call the built CLI.
mv "$TRY_WORK/bin/tt" "$TRY_WORK/bin/tt-original"
cat > "$TRY_WORK/bin/tt" <<EOF_WRAPPER
#!/bin/sh
if [ "\${1:-}" = chat ]; then
  unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_PROCESS_FILE TMUX TMUX_PANE
  export HOME="$fixture/home" TT_SERVER_STATE_DIR="$TRY_WORK/server"
  export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1
  exec "$node_bin" "$fixture/chat.mjs"
fi
exec "$TRY_WORK/bin/tt-original" "\$@"
EOF_WRAPPER
chmod +x "$TRY_WORK/bin/tt"

cat <<'TEXT'
What to look for at 100x30 and 55x24:
  - Enter /invite codex. After the folder-trust and undo notice, look for
    "Invited codex in a pane: confirmed (w1:p2)".
  - Enter /members. A blank terminal row separates the menu from the transcript.
    Press Up to select "Invite…" and Enter to open "Invite a harness".
    Select claude and press Enter. Look for "Invited claude in a pane: confirmed (w1:p3)".
  - Enter /who. Both members should say "(invited by you)".
  - Enter /invite codex again. Look for "codex is already live in this room".
  - Enter /quit to leave. This scenario uses a fake pane host and no real agents.
Fail if either launch needs confirmation, the menu touches the transcript,
the trust notice scrolls the invite result away, the invite goes to a different
room, or the duplicate invite adds another agent.
TEXT
