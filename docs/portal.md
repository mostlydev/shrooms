# Use the portal

The portal is a local web page that shows every room on your machine, who is in it,
and what is waiting on you. You can answer, message, and manage rooms from it.

![The Orrery theme: three rooms on their keepers' rings, and a list of things that need the operator](images/portal-orrery.png)

For the data model, HTTP API, and theme contract,
see the [portal design record](plans/portal-design.md).

## Open it

```sh
rooms portal
```

Run it in your own terminal, not inside an agent session. Your browser opens on the portal.
Press Ctrl+C in the terminal to stop it.

| Option | What it does |
|---|---|
| `--theme NAME` | Start with a specific built-in theme, for example `--theme basic` for a read-only view. |
| `--themes` | List the built-in themes. |
| `--no-open` | Print a private launch file instead of opening the browser. Open that file within 60 seconds. |
| `--port N` | Listen on a port you choose. |

The portal listens only on `127.0.0.1` and stops when you stop the command.
It does not start the server or install anything.

## Restart the portal

The bottom-left corner quietly shows the build the portal is running, for example
`0.51.3 · 03907cb`, clear of the status area and the needs dock. **Restart portal** in the
header starts the portal again without touching your terminal, asking for one plain
confirmation first since it interrupts the open view briefly. When a different build has
been put on disk since the portal started, for example after an update, the button names
it: **Restart on 0.51.4 · 9c1d2e3**.

A restart keeps the address and your session. The page reconnects by itself within a few
seconds, and loads again when the portal comes back on another build, with the room you had
open. Rooms, workers and the rooms server are not touched. The terminal prints a line when
the portal is back.

The restart checks the build on disk in a replacement process before closing the current
portal. It does not fetch or build anything. If the replacement cannot start, the current
portal stays open and the error appears beside the restart button. Fix the build and try
again. The read-only Basic theme shows no button, and neither does a portal run from the
standalone binary yet.

## Update and restart

When shrooms runs from a git checkout and the rooms server is the macOS service installed
from that same checkout, the portal checks quietly in the background for commits on its
main branch. While nothing newer is known, no **Update** button or panel is shown; offline
or transient check errors stay quiet.

When a clean fast-forward update is available, **Update to `<version/commit>`** appears in
the header. Clicking it asks one confirmation that names what changes (target version/commit,
commit subjects), which workers are mid-turn and would be interrupted, and how many running
workers restart in their saved sessions. If the set of busy workers changes before you
confirm—or while the new commit is building—the confirmation is withdrawn without touching
anything running, keeping any finished build ready so you can confirm with the current
activity.

Once confirmed, the portal builds the new commit apart from the running version inside the
checkout's `.git` folder with the Node the server runs, moves the checkout forward, swaps
the new build into place, restarts the rooms server, and—once the server reports the new
build—restarts the portal so the page loads again.

If the build fails, nothing running changes and a dismissible error appears in the header.
If the server does not come back on the new build, the earlier build and commit are put
back and the server is restarted on them, leaving the portal as it was. `rooms server status`
and `/who` in chat show the build the server is running and the last update result, so a
keeper can see it; an update is started only from the portal.

The button is absent for an installation that is not a git checkout (use `rooms update`),
where the server is not installed as a service from this checkout, or where the portal
cannot restart itself.

## Orrery

Orrery is the active theme. Lens is shelved and no longer appears in the portal switcher.
The switcher is hidden while there is only one offered theme. If you previously selected
Lens, the next launch defaults to Orrery. To open Lens explicitly, run `rooms portal --theme lens`.
Orrery uses the dark **Regions** night-ink look only; the light colour scheme is removed.
Custom portal themes that read `/api/v1/traffic` must declare `traffic`, `rooms`, `keepers` and `messages` in their manifest (otherwise `/api/v1/traffic` returns `403`); world geometry separately requires `world`, `rooms` and `keepers`.

![An open room in Orrery: members around the room, a line to the stick holder, a dashed plus for adding a member, and the side sheet with room needs, the latest messages and the composer](images/portal-orrery-room.png)

- **Regions map and camera.** Each keeper's rooms sit in a persistent dark region, unassigned rooms sit under **No keeper**, and positions survive reloads. Pan by dragging or with the keyboard, use the zoom and fit controls, **Find room** to jump by name, and the overlap chooser when rooms stack. Use **Place patch** from a keeper's sheet or menu (or `/keeper place` in chat) to reposition its patch cleanly without overlaps.
- **Focus by default.** Opening a room enters Focus on every screen size with one continuous Map↔Focus camera; returning via **Map** restores the saved map position. Circles are rooms (showing member counts and open-blocker / held-worker badges); Focus seats show a static activity icon and elapsed time plus inline role and **Model choices** controls.
- **Compact room header and badge overlays.** The room panel uses a compact two-row header (~80px): row one shows the room name (deduplicated when it matches the keeper name, with an accessible keeper link), **Following**/**↓ Latest**, **Expand**/**Restore**, **Map**, **⋯** and **×**; row two pins **Goals**, **Needs you**/**Notices** and **Members** badges with counts plus **Hide**. Clicking any badge opens one bounded overlay above mounted Chat (staying visible over expanded Chat too) without reflowing the conversation. A single open goal opens directly; multiple goals list compact rows with sticky **← All goals** restoring row focus and scroll, collapsible **Done when** criteria, and separate **Resolve…** (outcome + evidence + Cancel). Informational notices are shown separately and never counted as decisions.
- **Messages history.** **Messages** in the top bar opens a paged history of confirmed keeper-to-room exchanges (including cross-group asks and replies) with delivery and acknowledgement badges; live map packets can be hovered, focused or tapped for detail. Private operator conversations are excluded.
- **Settings grid and inline model/role controls.** The top-gear **Settings** button opens a modal grid grouped by harness across rooms (`Harness/Room`, `Roles`, `Model`, `Effort`, `Session`) with **Edit room default**, live preview/impact, staged catalog-drift rejection, explicit restart confirmation and partial-failure retry. Focus seats, **Members** rows and keeper headers also expose inline catalog-driven **Model choices** (with effort slider and catalog refresh) and multi-select room role popovers (**Visual Designer**, custom roles, distinct **None** vs **Inherit**, and **Undo**).
- **The conversation opens at the newest message** with **Following** enabled (including across resize/reflow) and pages history with **Older** and **Newer** (recovering gaps via **History incomplete · Retry**). Scroll up to pause without losing your place; **New messages ↓** or **↓ Latest** jumps back to the newest message. Clicking a harness highlights it without obstructing Chat.
- **Messages are formatted.** Lists, `code`, code blocks, bold, italic, links and headings in a message are
  drawn as such, with **Copy** on messages and code blocks. Anything else a message contains, including HTML, is shown as plain text. A link opens in a new tab.
- **Each sender has a colour**, on its name and on the bar beside its messages. A harness keeps the same colour
  everywhere, as in `tt chat`. An `@mention` of a member of the room takes that member's colour. A keeper's replies take its harness's colour. Your own messages are filled instead.
- **Links in messages keep the keyboard focus** while the conversation updates, so Tab to a link and Enter still opens it when new messages arrive.
- **Drag the sheet's left edge** to make it wider or narrower. With the edge focused, the Left and Right arrow keys
  do the same, Home and End go to the widest and narrowest, and a double-click returns to the usual width.
  The width is kept for the tab, across reloads and **Restart portal**.
- **Click a keeper's name** to see its rooms and your private conversation with it.
- **One-layer Escape.** In an open room, **Escape** dismisses one innermost visible layer (menu/popover, invite picker, Resolve form, confirmation, reply editor, open criteria, goal detail, overlay) without losing drafts or leaving room chat. Use **Map** or **×** to leave a room, or **Back** to exit an attention visit. Keeper sheets still dismiss on bare **Escape**.
- **Right-click** a room, member, or keeper for its actions. On touch, press and hold.
  On a keyboard, use the Menu key or Shift+F10. The **⋯** button in the sheet opens the same menu.
- **Drag a room** onto another keeper's ring to hand it to that keeper (showing a delivery-impact preview and **Confirm move** before applying).
- **Click the dashed `+` on any ring** (or **+ Start room** on narrow screens) to start a room right from the fleet: pick a recent/known folder, type to browse one level at a time inside your home directory, or explicitly opt in to create one new folder level (confirming the exact path), choose agents (defaulting to your saved `tt up` selection), keep or change the ring's keeper, and select **Start**. The top-left `+` remains **New keeper**.

Below 900 pixels wide, Orrery keeps Focus and the full-bleed room sheet with its **Members** badge and **+ Add** control.

## What "needs you" means

Orrery puts needs and their actions in one dock. It sits above the fleet on narrow screens.
Click a need to open its room, or use the action beside it without leaving the dock.
From the room sheet, **Needs attention** takes you to the room’s first need. Shapes distinguish the kinds of needs without relying on color.

| Line | What happened | What to do |
|---|---|---|
| **Blocker** | An agent needs a decision from you. | Full blocker text shows inline without a secondary **Show more** toggle. **Answer** opens a wider autogrow reply box in place (Enter sends, Shift+Enter adds a line, Escape cancels) with exact-request draft clearing and safe **Try again** / **Restore**. |
| **Held** | A headless worker stopped and is waiting, for example to be signed in again. | Fix the cause the line names, then **Resume**. The worker keeps its session. |
| **Held · missing its folder** | The worker's project folder is gone. | Put the folder back, or stop and remove the worker. |
| **Reconfirm** | A previously unconfirmed blocker predates a restart. | **Keep** it if it still applies. |
| **Long tool**, **Waiting input** | A worker has been busy, or has had messages queued, for longer than usual. | Look at the room. **Restart** if it is stuck. |
| **Lost** | A member's session ended. This is for information. It clears by itself once that member is known to be replaced, back under another name, stopped by someone, or removed. | Nothing, unless you want it back: add a member. |
| **Bring room up** | A worker started while its room was down. | Confirm to reopen the room and restart that worker in the same session. |
| **Reopen room** | The room was shut down with `rooms down`. It is in the room's menu, not the needs list. | Confirm to open the room again. No members are started: start its stopped workers from their menus, or add members, afterwards. |
| **Start**, **Start fresh** | A worker of an open room is stopped and not held. It is in the worker's menu. | **Start** resumes a worker you stopped, on its saved conversation. **Start fresh** is shown instead for a worker that stopped when it left the room, as in a room shutdown: its conversation ended then, so it asks first and starts a new one. Both are off while the room is down. |

A button that is greyed out names its reason, for example **Close room · Open blockers**.

## Send a message

Orrery's composer mirrors `tt chat` (see [Orrery theme rules](../themes/orrery/README.md)):

- Plain text, or `@everyone`, sends one message to the room.
- `@name` directs to a member (or multiple `@name` mentions share one message). `!@name` or `/interrupt` marks it urgent.
- `@keeper-alias` sends a private message to a registered keeper when no room member shares that name. Clicking a member circle adds its `@mention` to the composer.
- Typing `@` or `/` opens autocomplete above the composer (`↑`/`↓` select, `Tab`/`Enter` accept, `Escape` closes the list). Supported slash commands include `/to`, `/all`, `/interrupt`, `/go`, `/rooms`, `/bottom`, `/resolve`, `/invite`, `/keeper`, `/archive`, `/restore`, `/kick`, `/up`, and `/help`.
- A room that has a keeper shows **Message <keeper> privately** above the composer. It puts `/keeper message <keeper>` in front of the words, so they go to that keeper's inbox and are not posted in the room; pressing it again returns the words to the room.
- Press **Enter**, **Command+Enter**, or **Ctrl+Enter** to send; **Shift+Enter** adds a line (IME composition is guarded). In a keeper's sheet, plain text sends directly to that keeper.
The submitted draft clears immediately so you can keep typing without losing newer text; unconfirmed or expired deliveries show **Check conversation** (with same-request **Try again** when retryable), definitive refusals show **Not sent** + **Retry**, and **Restore** stays disabled while a newer draft is non-empty.

## Add a member

1. Open the room.
2. Click the dashed **+** beside the members. On a narrow screen, use **+ Add member** in the sheet instead.
3. Tick **Restricted** if the agent should refuse tool requests that need approval. Otherwise it gets full access.
   The first full-access **Add member** or **Start room** asks for acknowledgment. It is shared
   with the CLI for this profile. Cancel leaves the launch unstarted.
4. Choose the agent.

This starts a headless worker straight away. It can spend tokens and run tools.
It appears in the room when it has joined, usually within a minute.

The agents are greyed out when the server is not running. Start it in a terminal (`rooms server run`
on Linux; `rooms up --headless` starts it on macOS).

## Start a keeper

A keeper is an agent session that watches several rooms for you. The portal can start one
on the rooms server, with nothing to type.

1. Click the dashed **+** at the top left.
2. Type a name: lowercase letters, digits, `-` or `_`.
3. Leave **Full access** unticked for a restricted keeper: it runs `rooms` commands and reads files,
   and other tool requests are declined. Tick it to let the keeper use tools without asking.
4. Click **Start**. This runs a headless Claude Code session on the server. It can spend tokens.
5. The keeper is listed as **not registered yet**, then appears by itself, usually within a minute.
   Click a room under **Keep:** to give it that room.

On macOS **Start Codex** instead creates a private server keeper. Complete
`rooms keeper sign-in <name>` in an operator terminal, then run
`rooms keeper start <name> --harness codex`. Use the keeper panel for
questions and answers. This option has no full access or remote link.
The server resumes its original thread without another approval.
See [private Codex setup and limits](reference.md#private-server-run-codex-keeper-macos).

Click a keeper's name to open it. Under the name is its harness and a dot for its state:
grey when it is idle or reachable, blue and pulsing while it works, amber when it is held or unreachable,
dotted while it starts. A ring around the dot means the rooms server runs the keeper, and a small lock
means it is restricted. Hover the dot for the same in words. **Open in Claude** opens a server-run
keeper's session in Claude on the web; the session is also in Claude's session list on your other
devices as `keeper <name>`.

**Restart** in the keeper's **⋯** menu restarts a server-run keeper in the same session. It asks first,
and reads **Resume** when the keeper is held or paused.

**Start** is greyed out when the server is not running. Start the server in a terminal
(`rooms server run` on Linux; `rooms up --headless` starts it on macOS), or use a desktop app instead.
The same thing from a terminal: `rooms keeper start <name>`, `rooms keeper restart <name>` and `rooms keeper stop <name>`.

### Open a keeper in a desktop app instead

On macOS, under **Or open in a desktop app:** in the same panel:

1. Choose **Claude desktop** or **Codex desktop**.
2. The app comes forward on a new session with one line already typed. **Press Enter there.**
3. Back in the portal, the keeper shows as waiting, then appears by itself.

If the app cannot be opened, the panel shows the line to paste into a session you start yourself.
**Start over** stops waiting for a keeper; it does not close a session that already opened
or stop a keeper already starting on the server. The same thing from a terminal: `rooms keeper open <name>`.

To change a room's keeper later, choose a keeper under **Change keeper** in the room's **⋯** menu (choosing assigns at once and moves the room on the map) or drag the room onto another ring.
**Unassign** in a keeper's menu takes a room away from it and leaves the keeper registered.

## Rename a keeper

Open the keeper, open its **⋯** menu, and choose **Rename**. The keeper's name becomes a field: type the
new name and press Enter. Escape leaves the name as it was. Names are lowercase letters, digits, `-` and `_`.

The keeper keeps its rooms, its saved sets and its conversation, and its session is told its new name.

- **A keeper the server runs** keeps its session, with no restart. Its entry in Claude's session list is
  renamed to `keeper <new name>` within a few seconds. If Claude refuses the new title, the
  keeper's dot says which title Claude's list still shows; rename the entry there.
- **A keeper in a desktop app or your own session** keeps the title its session has in that app.
  Rename the session there if you want the two to match.

The same thing from a terminal: `rooms keeper rename <name> <new-name>`, or `/keeper rename <name> <new-name>` in `rooms chat`.

## Remove a keeper

Open the keeper, open its **⋯** menu, and choose **Remove keeper**. It asks once and says what will happen.
The keeper leaves the map and its rooms move to **No keeper**.

- **A keeper the server runs** is stopped. Its entry stays in Claude's session list until you archive it there.
- **A keeper in a desktop app or your own session** is unregistered. Its session stays open; close it there.
  A keeper that shows as unreachable is cleared the same way.

The same thing from a terminal: `rooms keeper stop <name>` for a server-run keeper, `rooms keeper unregister <name>` for any other.

## Close, restore, or delete a room

One step closes a whole room, members and all. Find it in a room's **⋯** menu.

| Action | What it does | When you can |
|---|---|---|
| **Close room** | Tells the room, stops its workers, removes its members, then archives the room with its history and keeper. The stopped workers are kept with the room. | No open blockers. |
| **Restore** | Brings an archived room back with nobody in it. Its kept workers are listed in the room's **⋯** menu, stopped, with **Start** or **Start fresh**. | Any time, from the **Archived** group. |
| **Delete room** | Tells the room, stops and removes its workers, removes its other members, then deletes the room's messages, notes, goals, and blockers for good. | Any time the rooms server can stop the workers. |

The first click changes nothing. It shows what will happen to each member and what is kept or lost. Click again to confirm, or **Cancel**.

- **A running worker** is told, then stopped. Any work in progress is interrupted. **Close room** keeps it with the room, stopped. **Delete room** removes it.
- **An agent in your own terminal** is told and removed from the room. Its session stays open.
- **A member that has already ended** is only cleared away.
- Files in the room's folder are never touched. Workers in other rooms and keepers are never stopped.
- **Delete room** discards the room's open goals and blockers. The confirmation counts them.

Members are told with one message, delivered the way any message to them is, and get 5 seconds before anything is stopped. No reply is waited for. Set `TT_ROOM_CLOSE_NOTICE_MS` where the portal runs to change the wait, up to 60000.

If a worker does not stop within 30 seconds, the room is left open and nothing is removed. The message names the worker, and the room's members are told the room was not closed. Try again, or stop that worker from its own menu.
If a member joined or left after the menu opened, or Delete would discard a goal or blocker it did not show, the action is refused. Open the menu again to see what is there now.
If the room closed but a stopped worker's record could not be cleared, the result line says so and gives the command that removes it.

Archived rooms are listed under **Archived (n)**. Joining or starting an archived room also restores it.

A worker that **Close room** kept does not run while the room is archived: the portal, `tt server resume` and `tt server restart` all refuse to start it until the room is restored. After **Restore**, start it from the room's **⋯** menu. A worker that had run left the room when it closed, which ended its conversation, so it offers **Start fresh** and joins again in a new one. A worker that never ran offers **Start**. **Remove** clears one you no longer want.
**Delete** on an archived room removes its kept workers with it. The confirmation names them, and it is only good for the room as archived: after **Restore**, open the menu again.

## Stop, restart, or remove a worker

| Action | Where | What it does |
|---|---|---|
| **Resume** | On a held worker's line in the needs list | Continues the worker in the same session. |
| **Restart** | On a **Long tool** or **Waiting input** line in the needs list | Restarts the worker in the same session. Asks first. |
| **Stop** | The worker's menu | Ends the worker's process. Click twice to confirm. |
| **Remove** | The running member's own menu, or the worker menu once it has stopped | In Orrery, one confirmation stops and removes a running member. An already stopped worker's record can still be removed separately. |
| **Remove from room** | The menu of an agent you started in your own terminal | Takes it out of the room. Its terminal stays open. Click twice to confirm. |

Use **Stop** to end the worker without deleting its record. **Remove** from a running member's menu interrupts work and removes the member and record only after the exact process has exited.
In Orrery, workers without a circle are reachable from the room's **⋯** menu.

**Close room** stops a room's workers and keeps them for **Restore**. **Delete room** stops and removes them.

## Troubleshooting

| What you see | What to do |
|---|---|
| The command refuses to start | You are inside an agent session. Run `rooms portal` in your own terminal. |
| The browser did not open | Over SSH the portal does not open a browser. Open the launch file it prints, on the same machine, within 60 seconds. |
| "No portal token in this tab" | The tab was opened by its address. Stop the portal, run `rooms portal` again, and use the page it opens. |
| The launch file is gone | It is deleted after one use or 60 seconds. Run `rooms portal` again. |
| **Add:** agents are greyed out | The line under them says why: the server is stopped, the seat is taken, or the room is down. |
| **Close room** or **Delete room** is greyed out | The button names what is in the way: answer the room's open blockers, or start the rooms server so it can stop the workers. |
| A new keeper stays "waiting" | Press Enter in the session the app opened. If no session opened, paste the line the panel shows. |
| A keeper stays "not registered yet" | Its line names the state. If it is held, fix the cause it names (for example, sign in to Claude Code), then **Resume** from its menu. **Remove keeper** removes it. |
| **Start** in New keeper is greyed out | The rooms server is not running. Start it, or open the keeper in a desktop app. |
| A server-run keeper has no **Open in Claude** link | Remote Control is off, still starting, or Claude declined it for this session. Hover the dot to see which. The keeper still works. |
| "Not confirmed" after an action | The portal could not tell whether it went through. Check the room, then use **Try again** or **Retry**. |
| The page stopped updating | The portal was stopped. Run `rooms portal` again; a tab from an earlier run cannot reconnect. A restart from the header is the exception: that page reconnects by itself. |
| The page still shows the old version after an update | The portal keeps running the build it started with. Click **Restart on …** if offered, or stop and reopen `rooms portal`. |
| A held delivery has a command but no **Send ack reminder…** button | The rooms server is stopped, it is running an older build, or the worker’s folder no longer routes to the room with the held delivery. Use the command shown when appropriate, or start or restart the server on the updated build. A non-idle worker does not show a held-delivery row. |
| No **Restart portal** button | The theme is read-only, the portal runs from the standalone binary, or it was started with `TT_PORTAL_NO_RESTART=1`. Stop it and run `rooms portal` again. |
| No **Update** button | shrooms is not running from a git checkout (use `rooms update`), or the portal cannot restart itself (see the row above). |
| **Update** is off | The panel says why: the rooms server is not installed as a service, runs from another installation, or this is not macOS. Run `rooms server install` from this checkout, or update in a terminal. |
| The update check refuses | The checkout has uncommitted changes to tracked files, is not on the main branch, or has commits its remote does not. Sort that out in a terminal, then check again. |
| "The rooms server did not come back on the new build" | The earlier build was put back and the server restarted on it. Read the server's log (`rooms server logs`), fix the cause, then check again. |

The portal cannot answer a worker's permission prompt, change a worker's permissions,
start or install the rooms server, or run arbitrary commands. Updating from the portal
is available only through the [supported source-checkout flow](#update-and-restart).
[Command reference](reference.md)
