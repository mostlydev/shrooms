# Portal operator stories

The baseline is Orrery on master [`7a260f7`][baseline]. Each story asks whether the action **works** and whether it is **obvious** without coaching, extra steps, or a jump that loses the operator’s place.

- **Works** — The action and its cues meet both bars on the baseline evidence.
- **Works-but-not-obvious** — A path works, but the operator can miss it, needs extra steps, or loses context.
- **Broken** — A visible path fails the intended result or misleads about what happened.
- **Missing** — The portal does not offer the outcome.

These are baseline assessments. In scratch, test discoverability before giving the operator the scripted steps.

## Find and talk to a keeper

### 01 · See the fleet at a glance — Works-but-not-obvious

As the operator I want to see my keepers, their rooms, unassigned rooms, and active work.

1. Open the fleet with 15 rooms at 1280px, then at 800px.
2. Compare a working room with a quiet room and a held room. Turn on reduced motion.

- **Screen** — Rooms group under keeper names or **No keeper**. Healthy working rooms pulse, quiet and held rooms stay still, and reduced motion retains a static working cue. The narrow list still identifies each group.
- **Machine** — Group assignments and activity match the scratch snapshot. Opening the fleet starts or stops no worker.
- **Obvious** — **No.** Keeper names are small ring captions, easy to mistake for decoration. Wojtek said, “The UI doesn't show keepers at all by name, and i can't click the keeper to talk to it”. [#462][keeper-ring] is the follow-up.
- **Automated** — [Orrery fleet activity and layout][orrery]. For [dense fleet][fleet], set `PORTAL_ORRERY_DENSE=1 PORTAL_ORRERY_FLEET_WORK=1`.

### 02 · Open and message a keeper — Works-but-not-obvious

As the operator I want to open a keeper and have a private conversation.

1. Try selecting the keeper from the middle of its ring, then by its name if needed.
2. Send a unique message with Enter, close the sheet, then reopen it.
3. At a fixed desktop viewport, compare ring positions before, during, and after opening and closing keeper and room sheets.

- **Screen** — The keeper sheet shows the message and reply once each. The exchange is absent from room chat.
- **Machine** — The exchange belongs to the keeper inbox, not the room stream. A refused message leaves its draft and does not claim delivery.
- **Obvious** — **No.** Today only the caption opens the keeper. Wojtek said, “Clicking the middle of a keeper really should select it”. He also said, “when you click a keeper name… The whole UI re-arranges itself. Causes a visual loss of context.” Keep the rings in place when a keeper or room sheet opens or closes, including when returning from room focus. [#462][keeper-ring] addresses selection. Check position separately.
- **Automated** — [Private keeper stream and reload][server] and [Orrery send outcomes][orrery]. Rehearse with [fake peers][e2e], step 2.

### 03 · Rename a keeper — Works

As the operator I want a new keeper name without starting over.

1. On its sheet choose **⋯ → Rename**, edit the name, and press Enter.
2. Try another rename and press Escape.

- **Screen** — The ring and sheet follow the new name without reload, the same rooms and conversation remain, and Escape cancels the second edit. A still-old Claude title is disclosed until updated.
- **Machine** — Inbox and worker identities, assignments, session, and Remote Control link do not change. A stale rename cannot affect another registration.
- **Obvious** — **Yes.** Rename is in the keeper’s own menu. Editing stays in the heading without a second confirmation.
- **Automated** — [Keeper rename and identity guards][keeper]. Rehearse with [keeper start][keeper-try], step 5.

### 04 · Remove a server-run keeper — Works

As the operator I want to stop and remove a keeper the server started without losing its rooms.

1. Choose **⋯ → Remove keeper** and read the effects.
2. Confirm once.

- **Screen** — The sheet closes, the keeper disappears, and its rooms move to **No keeper**. The confirmation says the Claude session-list entry stays until archived there.
- **Machine** — The exact keeper process stops and its inbox and worker record are gone. Room history and unrelated processes are unchanged.
- **Obvious** — **Yes.** The keeper’s menu offers one removal and names its effect before confirmation.
- **Automated** — [Server-run keeper stop][server] and [daemon keeper lifecycle][server-keeper]. Rehearse with [keeper start][keeper-try], step 7.

### 05 · Remove a keeper from my own session — Works

As the operator I want to unregister a keeper I started myself without closing its app.

1. Open a desktop-owned fixture keeper, choose **Remove keeper**, and confirm.
2. Check the room it used to keep.

- **Screen** — The confirmation says the session stays open, the keeper disappears, and its room moves to **No keeper**.
- **Machine** — The inbox is gone and the exact fixture process is still alive. A replacement inbox is never removed by a stale confirmation.
- **Obvious** — **Yes.** The keeper’s menu says the session stays open before the operator confirms.
- **Automated** — [Unregister and replaced-inbox guard][server]. Use the keeper in [fake peers][e2e].

## Work in a room

### 06 · Open a room and read the latest — Works-but-not-obvious

As the operator I want to open a room and see its conversation without hunting for it.

1. Open the busy fixture room from the fleet and note where its keeper’s ring was.
2. Scroll up, have a scratch peer post a new message, then choose **New messages ↓**.
3. Close the sheet and check the stage against its original layout.

- **Screen** — The conversation opens at the newest message with the composer underneath. A new message does not yank the reader down.
- **Machine** — Reading comes from the existing room and changes no membership, messages or workers.
- **Obvious** — **No.** Reading starts at the latest message, but opening a sheet narrows the fleet and moves its rings. The same rings should stay in place when opening or closing a room, including after returning from room focus.
- **Automated** — [Orrery conversation and scroll][orrery] and [read-only pagination][server]. Use the [dense fleet][fleet].

### 07 · Talk to the whole room — Works

As the operator I want to send one message to everyone in the room.

1. In alpha, type a distinctive message with no mention. Use Shift+Enter for a second line.
2. Press Enter.

- **Screen** — One posted message appears with both lines, the draft clears, and the status distinguishes posting from waking a recipient.
- **Machine** — One room event is recorded, without a directed recipient. No other room receives it.
- **Obvious** — **Yes.** The room already has a composer. Send once from there without choosing a receiver.
- **Automated** — [Orrery room send outcomes][orrery]. Rehearse with [fake peers][e2e], step 1.

### 08 · Talk to one member — Works

As the operator I want to address a member without notifying everyone.

1. Type `@`, select the exact member, and press Enter to accept. A member circle can insert the same mention directly.
2. Type the message, then press Enter to send.

- **Screen** — The completion itself sends nothing. The stream shows the chosen recipient and the posting status.
- **Machine** — The room event targets only that member, not its peers. A departed target is refused and no message is broadcast instead.
- **Obvious** — **Yes.** A member circle addresses that member. Completion offers the same choice without leaving the composer.
- **Automated** — [Address resolution and completion][client] and [server recipient checks][server]. Rehearse with [fake peers][e2e], step 1.

### 09 · Talk privately to the room’s keeper — Works

As the operator I want to message the keeper from the room without posting into room chat.

1. In alpha, press **Message fixture-keeper privately** above the message box, type `unique-private-check` and send. Typing `/keeper message fixture-keeper unique-private-check` does the same.
2. Open the keeper conversation and compare it with alpha.

- **Screen** — The private message is visible in the keeper conversation only. An unreachable or replaced inbox is reported with the draft retained.
- **Machine** — The addressed inbox receives the message. A replaced inbox with the same alias and the room stream receive nothing.
- **Obvious** — Yes. A room with a keeper shows **Message <keeper> privately** above the message box. Pressed, it reads **Private to <keeper> · not posted in the room** and the box holds the same `/keeper message` command a typist would write; pressing it again returns the words to the room. A room with no keeper shows nothing.
- **Automated** — [Private draft and slash-command routing][orrery] and [transactional inbox guard][server]. Extend [fake peers][e2e], step 2, from alpha.

### 10 · Answer a blocker — Works

As the operator I want to answer a blocker where I see it.

1. In the needs dock, choose **Answer**. Type a draft and press Escape once to cancel.
2. Reopen **Answer**, type the decision, and press Enter.

- **Screen** — One inline reply field opens without opening the room. Escape restores **Answer**. The actual reply clears the blocker and appears in the room stream.
- **Machine** — Cancel records nothing. Send resolves the exact blocker once, without touching other needs.
- **Obvious** — **Yes.** Answer lives on the blocker row and keeps the operator there.
- **Automated** — [Blocker action and stream][server]. Use `PORTAL_NEEDS_E2E=1` in [Orrery][fleet].

### 11 · Resume a held worker — Works

As the operator I want to resume a held worker once the reason it stopped has been addressed.

1. Find the held worker in the dock, inspect its reason, then select **Resume**.
2. Keep the same tab open until the worker is idle.

- **Screen** — The action stays on its dock row. The hold clears and the worker becomes idle.
- **Machine** — The same worker record and saved session resume. No sibling restarts.
- **Obvious** — **Yes.** The held row names its reason and offers Resume without opening another view.
- **Automated** — [Portal Resume writes the worker control state][server] and [daemon worker lifecycle][daemon]. [Orrery][fleet] exercises the held-row UI with seeded state, not a real resume. For the machine check use a fake daemon with a stopped fixture generation, seed a resumable hold against its saved session, and capture its next session ID.

## Manage members

### 12 · Add a member — Works

As the operator I want to start an agent in this room and see it join.

1. Open alpha, use the dashed **+** (or **+ Add member** in the narrow sheet), and choose a harness.
2. Repeat in beta with **Restricted** checked.

- **Screen** — Each selection starts once, without a second confirmation. The member joins without reload and the occupied seat becomes unavailable.
- **Machine** — One worker and process per selected seat. Alpha uses default full access and beta uses restricted access, as recorded in scratch server status.
- **Obvious** — **Yes.** The plus belongs to the room’s members and the choice starts the agent directly.
- **Scripted try-pr** — [Portal invite][invite], fake ACP only.

### 13 · Remove a member the server started — Works-but-not-obvious

As the operator I want to remove a server-started member and know that it stopped.

1. Open the member’s menu, choose **Stop**, and confirm. Wait for it to stop.
2. From the stopped worker’s menu choose **Remove** and confirm.

- **Screen** — **Remove** is blocked while stopping. Once removed, the worker entry is gone and the room remains. Its member stays in the room for a while, marked as removed, and is not reported or counted as lost.
- **Machine** — Prove the original process exited before removing its record. No sibling or external process is stopped.
- **Obvious** — **No.** Stop, wait, then find Remove after the worker changes state. Wojtek said, “closing rooms. It's too cumbersome”. The [G17 Close room flow](#close-archive-restore-or-delete) should handle the whole room without a per-member hunt.
- **Scripted try-pr** — [Portal management][manage], steps 1–3. [Worker-removal API test][server] verifies the stopped-only guard.

### 14 · Stop a member I started elsewhere when removing it — Broken

As the operator I want to know whether removing a live terminal member will stop it, and to choose a stop when that is what I need.

1. In [Orrery][fleet], open `room` and choose the second Claude stand-in (not the stick holder or held worker). Record its PID and start time.
2. Choose **Remove from room**, inspect the confirmation, then confirm and check that process.

- **Screen** — The confirmation should say whether the process will end and offer a stop path if it won’t. Today the roster entry goes but the confirmation does not explain that the process stays alive.
- **Machine** — Today [`member.remove`][actions] uses `kickMember` without a stop target. A future stop must end only the selected process and verify exit. The terminal’s [`rooms kick --stop`][cli-stop] previews and confirms an exact target.
- **Obvious** — **No.** The operator has to inspect a process to learn what Remove did. Wojtek asked, “Does that mean they keep running in some orphan processes? Because that's not good.”
- **Scripted try-pr** — [Orrery][fleet], use the non-server Claude stand-in, compare its PID and start time before and after removal, then let the scenario clean it up.

## Close, archive, restore, or delete

### 15 · Close an occupied room without deleting its history — Missing

As the operator I want to close a room and stop the workers the server started there, even under **No keeper**.

1. Open room actions for an unassigned room with a running fixture worker.
2. Look for **Close room**. When available, review the affected members and confirm.

- **Screen** — The room should show closing progress, then read as down with history still accessible. Today there is no Close room control.
- **Machine** — Room is down, managed processes are gone, history and files stay. Surface unverifiable stops as failures. [Portal actions][actions] do not expose `rooms down`.
- **Obvious** — **No.** G17 Close room owns this gap. Its design starts a graceful close from the room menu, records ready/not-ready as typed state transitions driven by commands, and offers **Stop now** without sending the operator to each member.
- **Scripted try-pr** — [Portal management][manage], unassign alpha before checking the menu. [Room down][down] exercises the terminal path separately.

### 16 · Archive an inactive room — Works

As the operator I want to hide an inactive room without losing its work.

1. Check that a live member blocks **Archive**. Stop the fixture worker and wait for it to end.
2. Choose **Archive**. Repeat with a room under **No keeper** in a fresh run.

- **Screen** — The menu explains why Archive is blocked. When eligible, the room disappears from the fleet and appears in **Archived** without reload.
- **Machine** — The same room, history, goals, assignment, declaration and stopped worker record remain. A background worker cannot reopen it.
- **Obvious** — **Yes.** Archive lives on the room and explains why it is unavailable before anything changes.
- **Scripted try-pr** — [Portal archive][archive], steps 1–2. On the second run unassign the keeper before archiving.

### 17 · Restore an archived room — Works

As the operator I want a room back on the fleet without accidentally starting its workers.

1. Open **Archived** and choose **Restore**.
2. Open the restored room and check its previous messages.

- **Screen** — The same room returns under its keeper, or **No keeper** if unassigned, without reload.
- **Machine** — Same room and history. The stopped fixture worker stays stopped and the declaration is unchanged.
- **Obvious** — **Yes.** **Archived** has a Restore action on each room and immediately shows the room back where it belongs.
- **Scripted try-pr** — [Portal archive][archive], step 3, for both runs from story 16.

### 18 · Delete an empty room — Works

As the operator I want to permanently remove one empty room after seeing what will be lost.

1. In an eligible **No keeper** room choose **Delete**, read the effects, then cancel once.
2. Repeat and confirm the named room.

- **Screen** — Cancel changes nothing. The confirmation says history is removed but folder files stay. Confirming removes just that room. If a member, worker record, open goal, or blocker prevents Delete, the menu says why.
- **Machine** — The selected room record and history are gone. Folder files, including `.talking-stick/room.toml`, and other rooms stay.
- **Obvious** — **Yes for an eligible room.** Delete names the selected room and its consequences before the one confirmation. Occupied-room cleanup is separate.
- **Scripted try-pr** — [Portal management][manage], steps 3–5. See [deletion and target guards][server].

### 19 · Delete an occupied room in one confirmed flow — Missing

As the operator I want to delete a room with server-started members without first hunting down each worker.

1. Before stopping anything, look for **Delete** in an unassigned room with a live fixture worker.
2. When available, inspect the affected processes and history, then confirm.

- **Screen** — A single review should name the room and workers, with progress or a named refusal. Today Delete is disabled until members and worker records are cleared separately.
- **Machine** — No deletion if a process could not be safely stopped or any other deletion guard still applies. No worker or folder outside the selected room changes.
- **Obvious** — **No.** G17 Close room owns this gap too. Delete uses the same typed-event state machine, including graceful ready/not-ready commands and **Stop now**, before removing history.
- **Scripted try-pr** — [Portal management][manage], unassign alpha and check the initial refusal. [Deletion code][retire] explicitly refuses worker records and does not stop them.

### 20 · Clean up leftover rooms from the fleet — Works-but-not-obvious

As the operator I want to clear leftover **No keeper** rooms without touching the rooms still in use.

1. Prepare alpha under **No keeper** and leave beta assigned. Try Delete before stopping alpha’s worker and read the first blocking reason.
2. Stop and remove alpha’s worker, then confirm Delete. Leave beta alone.

- **Screen** — The leftover remains findable under **No keeper** during cleanup. A gone managed enrollment does not block Delete once its worker record is gone. Only alpha disappears.
- **Machine** — Alpha’s process and worker record are gone. Its declaration and beta’s process, inbox assignment, and history remain. A live or unverifiable enrollment is not mistaken for a gone one.
- **Obvious** — **No.** The rehearsal unassigns, stops, waits, removes, then deletes. Unassign is fixture setup, not a requirement for real deletion. Wojtek said, “i can't delete or close them”. G17 should offer one Close or Delete flow on a leftover room, whether it has a keeper or not.
- **Scripted try-pr** — Adapt [Portal management][manage] by unassigning alpha first. [Gone-enrollment test][model] covers the cleanup guard.

## Recover

### 21 · Keep working after the rooms server restarts — Works

As the operator I want the same portal tab to recover when the rooms server restarts.

1. Open alpha in the [fake-peer portal][e2e]. Leave an unsent draft in its composer.
2. Stop only the scratch daemon. Check that Add member is disabled, then start a new scratch daemon on the same data and socket directories.
3. Keep the original tab open. Once the scratch worker is idle, send once and look for its reply.

- **Screen** — While the daemon is down, Add member explains why it is disabled. The same tab and draft survive. State and actions recover without reload, and the message and reply arrive once.
- **Machine** — Portal PID unchanged, daemon PID replaced, same worker record with just one live generation. Nothing sends automatically.
- **Obvious** — **Yes if the tab recovers on its own.** A daemon restart must not send the operator looking for a new portal tab, room, or draft.
- **Scripted try-pr** — [Fake-peer portal][e2e], with a daemon-only stop/start as described below. The [snapshot][model-src] polls daemon state. This baseline is source-backed only. The [stream restart test][server] restarts the portal, not the daemon.

## Keep the conversation across apps

### 22 · Keeper conversation shows what I said elsewhere — Missing

As the operator I want messages I typed to the keeper in its desktop session to show in the portal conversation.

> “It's interesting, because keeper messages sent in the UI show up in the desktop app, but desktop apps messages don't show here. Interesting to keep that in mind.” — Wojtek

1. Open a real scratch keeper’s portal conversation and its Claude session using **Open in Claude**.
2. Send a named test message from each side and compare both views.

- **Screen** — Both sides of the conversation should appear, with clear source labels. Today the portal shows inbox exchanges only. G23 will also consider explicitly naming that limit and linking to the harness session. That would explain the gap, not pass transcript mirroring.
- **Machine** — Keep native history distinct from the rooms inbox. If mirroring is approved, show each entry once and only for the right keeper, without re-sending anything.
- **Obvious** — **No.** The conversation does not say that it omits messages typed in Claude.
- **Scripted try-pr** — Extend [keeper start][keeper-try], step 4, with the scratch Claude session. [Portal keeper conversation tests][server] cover inbox exchanges only.

## Start a room

### 23 · Start a room from the portal — Missing

As the operator I want to choose a folder and agents and start a room directly from the fleet.

> “It should also be possible to make a room from the UI, choose a folder, etc. Right now there's no way to do that.” — Wojtek
>
> “Same + along the orbital, and then a lean component to create the room and add agents.” — Wojtek

1. Choose the dashed **+** slot on a keeper’s ring or on **No keeper**.
2. In the inline picker, choose a recent or known project folder, type to find a path, or explicitly name a new folder to create. List existing room folders and Git repositories under home first.
3. Choose Claude, Codex, Grok, or Agy, defaulting to the saved agent selection. Keep the selected ring’s keeper, choose another, or keep the room unassigned.
4. Select **Start**.

- **Screen** — The new room takes the **+** slot on its chosen ring, members show up as they join, and the rest of the fleet stays put.
- **Machine** — The selected folder is used, or created only when requested. One room starts with just the chosen workers and optional keeper, matching `tt up --headless --path <dir> --agents …` for worker startup. The browser cannot supply the host’s real folder path from a file input. Folder lookup and creation are server-side operator actions through the portal action API, with its operator, token, and origin checks.
- **Obvious** — **No.** There is no room-start **+** on the fleet today. The existing **+** opens New keeper or adds a member to an existing room, not a room.
- **Scripted try-pr** — Start with [dense fleet][fleet]. Check both rings for the missing affordance. When implemented, rehearse existing and new scratch folders and verify that an unauthenticated request cannot list or create folders. The [portal action catalogue][actions] has no room-start action on the baseline.

## Scratch run

- On a PR, use `scripts/try-pr <PR>@<full-SHA> <scenario> --no-chat`. For the follow-up on master, pin the actual master SHA in a disposable clone and run the same scenario with the [runner’s isolated setup][runner]. `try-pr` accepts a PR number, not `master`. Use Orrery.
- Use independent runs for destructive paths. Start with the fake peers. The real-Claude keeper scenario is scratch-only but uses a Claude login and leaves a test Remote Control entry. Record that entry for cleanup. Do not open real desktop sessions for the fake-peer checks.
- For story 21, take the daemon PID and start time from the scratch server’s `owner.lock`, verify both against the process, and send TERM only to that process. Wait for exit. Run the scratch `rooms server run` in a second terminal with the same isolated HOME, data, state, socket, and fake harness setup as the scenario. Stop that daemon before teardown. Do not use launchd, `rooms up --headless`, or `rooms server install`.
- Check `rooms snapshot --json`, `rooms server status --json`, and exact PID plus start time under the scratch profile. Compare a before and after file sentinel for destructive paths. A missing roster row is not proof of an exited process.
- Record one row per story with the SHA, viewport, screen result, machine result, functional **Pass** or **Fail**, **Obvious** yes/no, and screenshot name. Keep these verdicts separate. Show where an uncoached operator looked first and whether the view jumped. Screenshot refusals too. Do not use the terminal workaround to pass a missing portal action. Give failures an owner and PR, or record Wojtek’s deferral. Never capture a launch token or live room.

[baseline]: https://github.com/mostlydev/shrooms/commit/7a260f75397547238c936718f57cd50c05d1ff3f
[keeper-ring]: https://github.com/mostlydev/shrooms/pull/462
[orrery]: ../tests/portal-orrery.test.ts
[client]: ../tests/portal-client.test.ts
[server]: ../tests/portal-server.test.ts
[model]: ../tests/portal-model.test.ts
[model-src]: ../src/portal-model.ts
[keeper]: ../tests/keeper-server.test.ts
[server-keeper]: ../tests/server-keeper.test.ts
[daemon]: ../tests/server.test.ts
[actions]: ../src/portal/actions.ts
[retire]: ../src/portal/room-management.ts
[fleet]: ../scripts/try/portal-orrery.sh
[e2e]: ../scripts/try/portal-e2e.sh
[keeper-try]: ../scripts/try/portal-keeper-start.sh
[invite]: ../scripts/try/portal-invite.sh
[manage]: ../scripts/try/portal-management.sh
[archive]: ../scripts/try/portal-archive.sh
[down]: ../scripts/try/room-down.sh
[runner]: ../scripts/try-pr
[cli-stop]: reference.md#member-actions-with-the-mouse
