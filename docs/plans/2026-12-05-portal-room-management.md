# Portal room and keeper management (G17)

**Status:** approved by the operator on 2026-12-06 as the design to build. Implementation follows in scoped pull requests; nothing here is implemented yet.

Mockups, static HTML with invented names: [`orrery.html`](portal-room-management/orrery.html) and [`lens.html`](portal-room-management/lens.html). Open them from a checkout.

## Direction

The operator asked for two things after the first draft: a context menu on everything, so that basic actions such as stopping a member are always at hand, and a portal that shows state through shape and position with far fewer words.

## One menu per object

Every room, member and keeper has one menu. It is the same menu wherever that object appears: the fleet, an open room, the sheet, a list row.

- **Open it** with right-click, long-press, the object's ⋯ button, or the Menu key or Shift+F10 on a focused object.
- **Items are catalogue actions.** Each runs the same code and gives the same refusals as its command.
- **The snapshot supplies the menu.** Each object carries its items, whether each can run, and if not a reason of a few words. Themes and chat only draw it, so they cannot disagree.
- **An item that cannot run stays, greyed, with its reason:** "3 members", "stop first", "server stopped".

| Object | Items |
|---|---|
| Member (headless worker) | Message · Interrupt · Steer… · Restart · Stop (ends its process) · Start (when stopped) · Remove (when stopped) |
| Member (in a pane) | Message · Remove from room (drops its membership; its process keeps running) |
| Room | Open · Add member › · Keeper › · Shut down or Bring up · Archive or Restore · Delete |
| Keeper | Message · Give a room › · Rooms. Registering and unregistering a keeper stay outside the portal, as today. |
| Empty fleet space | New keeper · Archived rooms |

## Confirming

- **No dialogs.** An item that needs a confirm turns into a button named for its effect, in place: "Remove claude", "Delete docs-site and its history". A second press runs it; anything else cancels.
- **What confirms:** Delete room, Remove worker, Remove from room, Shut down, and, as in the shipped portal, Restart, Pause and Stop.
- **What does not:** Add member, Archive, Restore, Bring up, Message, keeper changes. Each is undone by its opposite.

## What state looks like

| State | Orrery | Lens |
|---|---|---|
| Can add a member | dashed plus in the next free slot of the orbit | "Add:" and a button per harness |
| Stopped member | dashed, faded ghost in its slot | "claude is stopped." |
| Down room | dashed, dimmed cap with a power mark | "billing, down." |
| Archived room | leaves its orbit for the archive chip | under "Archived" |
| New keeper waiting | pulsing dashed orbit with its name | "waiting…" |

## New actions

| Action | Same as | Notes |
|---|---|---|
| `room.invite {room_id, harness, restricted?}` | `rooms invite --headless` | Never sets up the server service; if the server is not running the item is greyed with "server stopped". |
| `room.down {room_id}` | `rooms down` | Confirm. Starts the shutdown and returns at once; the room shows as closing and the stream carries progress while members park. |
| `room.up {room_id}` | `rooms up --headless` | Only for a down room. Shares the headless start checks. Resumes, in its own session, a worker whose bootstrap finished but could not enrol while the room was down. Never a fresh restart. |
| `room.archive`, `room.restore {room_id}` | new `rooms archive`, `rooms restore` | See below. |
| `room.delete {room_id, name}` | new `rooms delete` | Confirm. Server checks the name. |
| `worker.interrupt {worker_id}` | `rooms server interrupt` | |
| `worker.steer {worker_id, text}` | `rooms server steer` | Opens a one-line field. Lands mid-turn on Codex. On other harnesses a busy worker takes it at the front of its next turn; the portal never interrupts on its own. Interrupt is its own menu item. |
| `worker.remove {worker_id}` | `rooms server remove` | Confirm. Erases that worker's saved session. |
| `member.remove {room_id, agent_id}` | `rooms kick` | Confirm. For members that are not server workers. |
| `keeper.start {alias}` | none | Returns the line to paste. Refuses a name in use. |

## Rules behind the menus

**Archive.** A room flag. An archived room is hidden from the fleet, chat `/rooms` and `rooms list`; nothing is removed; it is exempt from the seven-day idle cleanup. Greyed while the room has members, open blockers, a shutdown or move in progress, or a running, paused or held worker. Its keeper designation and open goals are kept; while archived it sends its keeper nothing and raises no needs. A join or `rooms up` in its folder restores it.

**Delete.** The refusals of today's room removal: members, open blockers, open goals, a shutdown or move in progress. Also refused while any worker record still routes to the room, stopped ones included; those are removed one at a time with their own confirm, never as a side effect. The room's declaration file is left, so a later join creates a new empty room.

**Stopping members, so a room can be archived.** Stop on each member, or Shut down on the room, which asks members to park and then stops them.

**Down room with a held worker.** The need is about the room: "billing is down · codex waits", with one button, Bring up. Restart and Resume are not offered while the room is down. A missing folder still comes first. `tt server status` and chat `/who` say the same.

## Two defaults proposed

1. **Start a keeper: a pasted line.** Name the keeper, copy one line into a new Claude session, and its orbit turns solid when it registers. Reason: the keepers in use here are desktop-app sessions, which nothing can open from outside, and only a keeper's own session may register its inbox. Opening one in a terminal pane comes with G14.
2. **New members get full access, with a visible switch to Restricted.** Reason: that is what `rooms invite --headless` does, and a restricted headless worker refuses anything its harness would ask about, so it cannot do ordinary room work.

**Risk to weigh on the second default.** Choosing a harness starts a paid worker at once, with full access unless Restricted was switched on first. It spends tokens and runs tools until it is stopped. The switch sits in the picker, above the click, and shows the current mode.

## Chat parity

- `/who` and `/rooms` open the same menus on the selected row, each with the blank separator row above it.
- `/archive`, `/restore`, `/delete`, and `/rooms` gains an "Archived (n)" group.
- `/who` shows the down-room line for a held worker.

## Changed from the first agreed draft

- Adding a member has no extra Start step; choosing the harness is the act. The reviewers had agreed a confirm; the operator's direction is that only destructive actions confirm.
- `room.up` is drawn without a confirm for the same reason. The down-room pull request in progress ships it with one; whichever lands, the menu follows the catalogue.
