#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The goals scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Use the isolated paths from scripts/try-pr." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

# A small editor for the add and edit steps, so the run does not depend on the
# tester's own $VISUAL. Each call takes the next brief from a queue.
cat > "$TRY_WORK/goal-briefs" <<'TEXT'
Write the goals guide for operators
Write the goals and blockers guide for operators
TEXT
cat > "$TRY_WORK/bin/goal-editor" <<EOF
#!/bin/sh
brief=\$(head -n 1 "$TRY_WORK/goal-briefs")
tail -n +2 "$TRY_WORK/goal-briefs" > "$TRY_WORK/goal-briefs.next" && mv "$TRY_WORK/goal-briefs.next" "$TRY_WORK/goal-briefs"
printf '# Brief\n%s\n\n# Done when\nThe guide is published in docs/\n' "\$brief" > "\$1"
EOF
chmod +x "$TRY_WORK/bin/goal-editor"

node --input-type=module - <<'JS'
const { TalkingStickService } = await import(process.env.TRY_CLONE + "/dist/index.js");
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const agent_id = "codex:fixture-manager";
  const { room_id } = service.joinPath({ agent_id, context_path: process.env.TRY_ROOM });
  const add = (brief, completion_criterion) => service.addGoal({ room_id, agent_id, brief, completion_criterion });
  add("Make roles survive restarts and new joins across every harness that joins this room, including headless workers started from saved sets",
    "A restarted room and a fresh join both show the same roles in /roles and tt instructions show");
  add("Fix the footer order (see #503)", "Members appear before the badge at 60, 80 and 120 columns");
  const close = (status, evidence) => service.closeGoal({ room_id, agent_id, goal_id: add(`Closed as ${status}`, "Fixture").goal_id, status, evidence });
  close("done", "Merged https://github.com/mostlydev/shrooms/pull/513 at daa8aff.");
  close("failed", "The old launcher cannot keep the handover window.");
  close("withdrawn", "Not needed after #511.");
  service.addBlocker({ room_id, agent_id, goal_id: "G1", body: "May we restart the shared server to test this?" });
  service.leaveRoom({ room_id, agent_id });
} finally {
  service.close();
}
JS

printf 'VISUAL=%s\n' "$TRY_WORK/bin/goal-editor" > "$TRY_WORK/chat.env"
VISUAL="$TRY_WORK/bin/goal-editor"
cat <<TEXT
The room has goals G1 and G2 open and G3 done, G4 failed, G5 withdrawn. Chat uses a scripted editor:
VISUAL=$VISUAL
Run this at 60, 80 and 120 columns, and once with NO_COLOR=1 (start a fresh try-pr run each time).

1. Type /goals. Look for “Goals · 2 open”, the legend “○ open · ✓ done · ✗ failed · – withdrawn” (80 columns and wider),
   G1 and G2 with ○, a “▸ 3 closed” row, and a blank row between the panel and the chat stream.
2. Down to “▸ 3 closed” and press Enter: G3 ✓, G4 ✗ and G5 – appear. Enter on the group hides them again.
3. Select G1 and press Enter: the full brief, “Done when”, “set by codex”, and “Blockers  B1 (open)” are readable.
   Page Down / Up scroll when it does not fit. Esc returns to the list.
4. Press a: the editor runs and the panel shows “Added G6.” with G6 selected.
   Press e on G6: the panel shows “Edited G6.” and G6 reads “Write the goals and blockers guide for operators”.
5. On G6 press c, then d: the composer holds “/goals close G6 done ”. Type “Published at docs/goals.md” and Enter.
   Chat prints “Closed G6 as done.” Repeat on G2 with c, f (failed) and on G1 with c, w (withdrawn), each with a reason.
6. Type /goals all, select G3 and press Enter: the reader lists “Pull requests” with the pull/513 link.
   G2 shows “Mentions (not verified as PRs): #503”. Press Esc twice.
7. From a separate shell (a second client), run:
     cd $TRY_ROOM && TALKING_STICK_DATA_DIR=$TALKING_STICK_DATA_DIR $TRY_WORK/bin/tt events --all --event goal_added,goal_updated,goal_closed
   Look for goal_added G6, goal_updated G6, and goal_closed for G6 done, G2 failed and G1 withdrawn, each with your evidence.

Fail if the panel overflows a line or loses the selected row, if colour is the only way to tell statuses apart with NO_COLOR=1,
if any step leaves panel text in the chat scrollback after Esc, if an edit or close is missing from step 7,
or if a closed goal offers e or c.
TEXT
