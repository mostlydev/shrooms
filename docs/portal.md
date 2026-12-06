# Use the portal

The portal is a local web page that shows every room on your machine, who is in it,
and what is waiting on you. You can answer, message, and manage rooms from it.

![The Orrery theme: three rooms on their keepers' rings, and a list of things that need the operator](images/portal-orrery.png)

This guide covers shrooms 0.50.0. For the data model, HTTP API, and theme contract,
see the [portal design record](plans/portal-design.md).

## Open it

```sh
rooms portal
```

Run it in your own terminal, not inside an agent session. Your browser opens on the portal.
Press Ctrl+C in the terminal to stop it.

| Option | What it does |
|---|---|
| `--theme NAME` | Optional starting theme override (useful for scripts or `basic`). You can switch between Orrery and Lens from inside the portal; your last choice is remembered. |
| `--themes` | List the built-in themes. |
| `--no-open` | Print a private launch file instead of opening the browser. Open that file within 60 seconds. |
| `--port N` | Listen on a port you choose. |

The portal listens only on `127.0.0.1` and stops when you stop the command.
It does not start the server or install anything.

## Two themes

Switch between **Orrery** and **Lens** directly from the portal—using the theme switcher in Orrery's header near **Live**, or the **Theme: Orrery · Lens** line at the bottom of Lens. The portal stays running, your open room carries across, and your choice is remembered for next time.

### Orrery (default)

![An open room in Orrery: members around the room, a line to the stick holder, a dashed plus for adding a member, and the side sheet with room needs, the latest messages and the composer](images/portal-orrery-room.png)

- **Rings are keepers.** Each room sits on the ring of the keeper that tends it. Rooms without one share the **No keeper** ring.
- **Circles are rooms.** The number is the member count. A red badge counts open blockers; an amber badge counts held workers.
- **Click a room** to see its members. A line joins the room to the member holding the talking stick.
  Click a member circle to address it. The side sheet shows the room's keeper, any needs, and
  the conversation with the composer below. Open the goals count in the header to see only open goals.
- **The conversation opens at the newest message.** Scroll up to read without losing your place.
  **New messages ↓** jumps to the latest, as does sending a message.
- **Click a keeper's name** to see its rooms and your private conversation with it.
- **Escape** or **All rooms** goes back.
- **Right-click** a room, member, or keeper for its actions. On touch, press and hold.
  On a keyboard, use the Menu key or Shift+F10. The **⋯** button in the sheet opens the same menu.
- **Drag a room** onto another keeper's ring to hand it to that keeper.

Below 900 pixels wide, Orrery becomes a plain list. The room sheet includes a Members list
and **+ Add member** because the member orbit is hidden.

### Lens

![The Lens theme overview: each room with its most urgent line, action buttons, and the keepers](images/portal-lens.png)

Lens is one column of text. Switch to it from Orrery's header (or start directly with `rooms portal --theme lens`). It opens on the first room that needs an answer, or on the room you had open when you switched.

- **Next room** moves to the next room that needs you.
- **How things stand** lists every room and keeper.
- Each room, member, and keeper has its actions on the line below it.

Both themes show the same rooms and offer the same actions.

## What "needs you" means

The list of things that need you is always on screen. Each line names the room and has a button for the usual fix.

| Line | What happened | What to do |
|---|---|---|
| **Blocker** | An agent needs a decision from you. | **Answer**, type your reply, and send. The answer closes the blocker. |
| **Held** | A headless worker stopped and is waiting, for example to be signed in again. | Fix the cause the line names, then **Resume**. The worker keeps its session. |
| **Held · missing its folder** | The worker's project folder is gone. | Put the folder back, or stop and remove the worker. |
| **Reconfirm** | A goal or blocker predates a restart. | **Keep** it if it still applies. |
| **Long tool**, **Waiting input** | A worker has been busy, or has had messages queued, for longer than usual. | Look at the room. **Restart** if it is stuck. |
| **Lost** | A member's session ended. This is for information. | Nothing, unless you want it back: add a member. |
| **Bring room up** | A worker started while its room was down. | Confirm to reopen the room and restart that worker in the same session. |

A button that is greyed out names its reason, for example **Archive · 3 members**.

## Send a message

Open a room, choose who it is for under **To** (the room, one member, or the room's keeper),
type, and press **Send**. Your message appears in the room when it has been posted.
A short line beside Send says whether the recipient was woken.

## Add a member

1. Open the room.
2. In Orrery, click the dashed **+** beside the members. On a narrow screen, use **+ Add member** in the sheet instead. In Lens, use the **Add:** line.
3. Tick **Restricted** if the agent should refuse tool requests that need approval. Otherwise it gets full access.
4. Choose the agent.

This starts a headless worker straight away. It can spend tokens and run tools.
It appears in the room when it has joined, usually within a minute.

The agents are greyed out when the server is not running. Start it in a terminal (`rooms server run`
on Linux; `rooms up --headless` starts it on macOS).

## Start a keeper

A keeper is an agent session that watches several rooms for you. The portal can start one
on the rooms server, with nothing to type.

1. In Orrery, click the dashed **+** at the top left. In Lens, click **+ New keeper**.
2. Type a name: lowercase letters, digits, `-` or `_`.
3. Leave **Full access** unticked for a restricted keeper: it runs `rooms` commands and reads files,
   and other tool requests are declined. Tick it to let the keeper use tools without asking.
4. Click **Start**. This runs a headless Claude Code session on the server. It can spend tokens.
5. The keeper is listed as **not registered yet**, then appears by itself, usually within a minute.
   Click a room under **Keep:** to give it that room.

A keeper the server runs has a **server-run** line with its state, its access, and Remote Control.
**Open in Claude** on that line opens the same session in Claude on the web, and the session is in
Claude's session list on your other devices as `keeper <name>`.

| Action | Where | What it does |
|---|---|---|
| **Restart** | The keeper's menu (Orrery) or the line under it (Lens) | Restarts the keeper in the same session. Asks first. It reads **Resume** when the keeper is held or paused. |
| **Stop** | Same place | Ends the session and removes the keeper's inbox. Asks first. The entry in Claude's session list stays until you archive it there. |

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

To change a room's keeper later, open the room. In Orrery, choose **Change keeper** in the room's **⋯** menu or drag the room onto another ring.
In Lens, click a keeper's name under **Keeper**.
**Unassign** in a keeper's menu takes a room away from it and leaves the keeper registered.

## Archive, restore, or delete a room

| Action | What it does | When you can |
|---|---|---|
| **Archive** | Hides the room from the active view. History, open goals, and its keeper are kept. | No members, no open blockers, no running, paused, or held workers. |
| **Restore** | Brings an archived room back. | Any time, from the **Archived** group. |
| **Delete** | Removes the room's messages, notes, goals, and blockers. Files in the folder stay. | No members, no worker records, no open goals or blockers. Click twice to confirm. |

Find these in a room's menu in Orrery, or on the line under a room in Lens.
Archived rooms are listed under **Archived (n)**. Joining or starting an archived room also restores it.

## Stop, restart, or remove a worker

| Action | Where | What it does |
|---|---|---|
| **Resume** | On a held worker's line in the needs list | Continues the worker in the same session. |
| **Restart** | On a **Long tool** or **Waiting input** line in the needs list | Restarts the worker in the same session. Asks first. |
| **Stop** | The worker's menu (Orrery) or the line under it (Lens) | Ends the worker's process. Click twice to confirm. |
| **Remove** | Same place, once the worker has stopped | Deletes the stopped worker's record. Click twice to confirm. |
| **Remove from room** | The menu of an agent you started in your own terminal | Takes it out of the room. Its terminal stays open. Click twice to confirm. |

A worker's menu shows **Stop** while it runs and **Remove** once it has stopped.
In Orrery, workers without a circle are reachable from the room's **⋯** menu.

To empty a room before archiving or deleting it: stop each worker, then remove it.

## Troubleshooting

| What you see | What to do |
|---|---|
| The command refuses to start | You are inside an agent session. Run `rooms portal` in your own terminal. |
| The browser did not open | Over SSH the portal does not open a browser. Open the launch file it prints, on the same machine, within 60 seconds. |
| "No portal token in this tab" | The tab was opened by its address. Stop the portal, run `rooms portal` again, and use the page it opens. |
| The launch file is gone | It is deleted after one use or 60 seconds. Run `rooms portal` again. |
| **Add:** agents are greyed out | The line under them says why: the server is stopped, the seat is taken, or the room is down. |
| **Archive** or **Delete** is greyed out | The button names what is in the way. Stop and remove workers, and close open blockers and goals. |
| A new keeper stays "waiting" | Press Enter in the session the app opened. If no session opened, paste the line the panel shows. |
| A keeper stays "not registered yet" | Its line names the state. If it is held, fix the cause it names (for example, sign in to Claude Code), then **Resume** from its menu. **Stop** removes it. |
| **Start** in New keeper is greyed out | The rooms server is not running. Start it, or open the keeper in a desktop app. |
| Remote Control shows "unavailable" | Claude declined Remote Control for this session. The keeper still works; there is no link. |
| "Not confirmed" after an action | The portal could not tell whether it went through. Check the room, then use **Try again** or **Retry**. |
| The page stopped updating | The portal was stopped. Run `rooms portal` again; a tab from an earlier run cannot reconnect. |

What the portal cannot do: answer a worker's permission prompt, change a worker's permissions,
start the rooms server, install or update shrooms, or run commands. Use the terminal for those.
[Command reference](reference.md)
