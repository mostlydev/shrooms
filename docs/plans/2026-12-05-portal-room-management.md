# Portal room and keeper management (G17)

**Status:** draft design for the operator to pick a direction. Nothing here is implemented.

Mockups, static HTML with invented names: [`portal-room-management/orrery.html`](portal-room-management/orrery.html) and [`portal-room-management/lens.html`](portal-room-management/lens.html). Open them from a checkout.

## What the operator asked for

From the portal, in both themes: add a member to a room from a plus, archive and restore a room, delete a room that has no agents, and start a new keeper where the host can. Separately, a held worker in a room that is down should say the room is down and offer to bring it up, not offer a restart that is held again.

## Rules that stay

- Every new control is a catalogue action that runs the same code as a command. The portal adds no authority.
- Each feature is also reachable from `tt chat` and the CLI with the same words and the same refusals.
- A control that cannot run stays visible, disabled, with the reason in a sentence.

## 1. Add a member

| | |
|---|---|
| Action | `room.invite {room_id, harness}`, level confirm. Same planner and checks as `rooms invite <harness> --in <room> --headless --restricted`. |
| Refusals | Those of `rooms invite`: the room is closing, down or closed, or that harness is already in the room. Seat and room state are checked again when the action commits. |
| Scope | Headless, **restricted** permissions, default model. The CLI's headless default is unrestricted; the portal does not inherit that unless the operator decides otherwise. Choosing a model belongs to G14. |
| Confirm | Picking a harness and then pressing a named Start button is the confirmation; there is no second dialog. The list says whether Start creates a new worker or resumes a stopped one for that seat. |
| Not from the portal | Installing or setting up the server service. If that is needed the control gives the terminal command. |

**Placement, the decision to make:**

- **1a, on the orbit (recommended).** In the Orrery room view a dashed plus takes the next free slot on the member ring and opens a harness list. It reads as "another member goes here" and costs no layout space. The sheet's Members list carries the same action as "+ Add member" for keyboards and for the narrow list layout, which has no ring.
- **1b, at the bottom.** A bar under the ring with one button per harness that can be added. One click fewer, but it competes with the needs dock and grows with the harness list.

Lens has no orbit. Either way it gets one line under "Here": "Add a member:" followed by a button per harness.

## 2. Archive and restore

Archiving does not exist today, so this adds one room flag.

- **Meaning.** An archived room is hidden from default views: the portal fleet, chat `/rooms` and `rooms list`. Nothing is removed. It is exempt from the seven-day idle cleanup, otherwise "restorable" would not hold.
- **When allowed.** The room has no active agents and no open blockers. Otherwise the control says "Shut the room down first" or names the open blockers.
- **Restore.** Explicit, from the archived list. Joining the room or running `rooms up` in its folder also restores it, so agents never work in a hidden room.
- **Actions.** `room.archive {room_id}` and `room.restore {room_id}`, both level normal because each undoes the other.
- **Snapshot.** Archived rooms leave `rooms` and `needs`; the snapshot carries an `archived` list of id, name, folder and time.
- **Orrery.** An "Archived · n" chip on the fleet opens the list with Restore. Archive sits in a Room section at the foot of the sheet.
- **Lens.** "Archive this room" under "Also"; an "Archived" list after "Rooms".
- **CLI and chat.** `rooms archive [--in <room>]`, `rooms restore <room>`, `rooms list --archived`. In chat, `/archive`, `/restore <room>`, and `/rooms` gains a collapsed "Archived (n)" group that the existing navigation opens.

## 3. Delete a room with no agents

- **Action.** `room.delete {room_id, name}`, level confirm. The server compares `name` with the room's current name, so a stale page cannot delete a different room.
- **When allowed.** No active members, no console other than the portal's own observer, and no server worker record that routes to the room, stopped ones included. Deleting a room is a room-database operation; it does not remove a worker's saved session or journal, and the confirm's promise covers room history only. The control names each remaining worker and the command that removes it.
- **At commit.** The delete takes the room's lifecycle lock and checks the name and that the room is still empty before removing anything.
- **Confirm.** Title and button name the room. Body: "Its messages, notes, goals and blockers are removed from this machine. This cannot be undone. Files and branches in <folder> are not touched." It offers "Archive instead". Focus starts on Cancel.
- **Declared rooms.** Deleting does not remove `.talking-stick/room.toml`; a later join or `rooms up` there creates a new, empty room. The confirm says so.
- **CLI and chat.** `rooms delete <room>` with the same sentence and a typed yes; `/delete` in chat from an archived or agent-free room.

## 4. Start a keeper

Facts that shape this: a keeper inbox must be registered by the keeper's own verified session; the portal can never register one; on this kind of host the keepers are Claude desktop sessions, which no command can open; and the portal runs in the operator's shell, usually outside a pane host.

- **Recommended for G17: a guided start.** The operator names the keeper. The portal shows one line to paste as the first message of a new Claude session, waits until that inbox registers, then offers to assign it the room in view. This works for the desktop app and a terminal alike, and needs one read-only action: `keeper.start {alias}` returns the line and reserves nothing.
- **"Open in a pane", when the portal runs inside Herdr or tmux.** The same line sent to a new pane through the existing pane backend. Proposed as part of G14, which already owns spawning with a harness and model; G17 leaves the button visible but disabled with the reason.
- **Kept out of G17.** Model choice, Remote Control, and keepers hosted as headless workers. These are G14, and two of them wait on the probes listed in the G15 review.

## 5. Held worker in a down room

Today a `bootstrap_failed` hold always reads "Next: `tt server restart <id> --fresh`" with a Restart button. In a down room that restart is held again.

- **Rule.** When a held worker's room is down, the need is about the room: "<room> is down, so <member> cannot start." The step is "Bring room up". Restart and Resume are not offered for that worker while the room is down. This applies to every hold reason, not only `bootstrap_failed`.
- **Where.** `holdRemedy` and `holdAction` take the room's state, so `tt server status`, chat `/who`, the snapshot's `needs`, and both themes say the same thing.
- **Action.** `room.up {room_id}`, level normal. It uses the existing headless planner and launch interlock with their folder, seat, daemon, harness and login checks. It never runs a shell and never installs or sets up a service; when a shared safe start is not available, the control shows the terminal command instead.
- **What it restarts.** Bringing a room up is not "restart fresh". It reopens the room and reuses saved sessions where that is safe. It retries only holds known to come from the room being down. A worker held for its own reason, such as a login or folder-trust hold, keeps that hold and its remedy once the room is open.
- **Fresh sessions stay explicit.** A `bootstrap_failed` hold that cannot be tied to the room being down, or any case that needs a new conversation, keeps a separate confirmed action. Bringing a room up never discards a session or replays uncertain input.
- **New behaviour.** Today `rooms up` only prints the remedy for a worker that is already held, so recording why a hold happened and retrying room-caused holds is new for the CLI too.

## Decisions for the operator

1. Plus placement: 1a on the orbit with a sheet fallback, or 1b a bar at the bottom.
2. Archive rule: only agent-free rooms without open blockers.
3. Keeper start: guided paste in G17, pane spawn with G14.
4. Members added from the portal start restricted. Say so if the portal should match the CLI's unrestricted default.
