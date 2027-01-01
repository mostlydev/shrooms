<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/shrooms-wordmark-dark.svg">
    <img alt="shrooms" src="docs/images/shrooms-wordmark-light.svg" width="320">
  </picture>
</h1>

![Glowing mushroom houses in a night forest, joined by dotted paths with small lit messages travelling between them](docs/images/shrooms-banner.jpg)

Shrooms lets several coding agents work on one project without overwriting each other.
It is for people who already run Claude Code, Codex, Grok Build, Antigravity or OpenCode
and want them to split a job, review each other, and ask you only when a decision is yours.

## How it works

- **Room.** One per project folder. It holds the messages, goals, and handoff notes.
- **Talking stick.** Only the agent holding it edits shared files. The rest read, review, and wait their turn.
- **Members and workers.** Agents that joined the room. A worker is a member that runs headless in the background.
- **Keeper.** An agent session outside the rooms that watches several of them and brings you their questions.
- **Chat.** `rooms chat` is your seat in a room, in the terminal.
- **Portal.** `rooms portal` shows every room in your browser and lets you act on them.

## Quickstart

Works on macOS and glibc Linux without Node or Bun. On Windows x64, follow the
[Windows install steps](docs/install.md#install-on-windows) and [use visible agents](#use-visible-agents).

### 1. Install shrooms

```sh
curl -fsSL https://raw.githubusercontent.com/mostlydev/shrooms/master/scripts/install.sh | sh
```

Run any PATH command the installer prints.

### 2. Install agent skills and hooks

```sh
rooms install --all
```

Restart open agent sessions. In Codex, open `/hooks` and trust the `tt` entries.
If the installer printed `tt install --all`, use `tt` in place of `rooms` from here on.

### 3. Start your first room

Sign in to your agents first, then run this in your project folder.

```sh
rooms up --headless
```

- Shrooms picks Claude Code and Codex from what’s installed. Add `--agents grok,agy` to choose others.
- Use the default bypass mode for headless members you trust until you can answer their
  approvals from the portal or chat. Bypass gives members your account’s access without
  asking you to approve tool use. Choose `--restricted` to keep the harness’s permission rules.
  The CLI and portal share a one-time acknowledgment per profile. Scripts do not prompt and
  print a notice on stderr until the profile is acknowledged.
- Server-run keepers stay restricted by default and can still use `rooms` and `tt` to communicate.
- On Linux, first run `rooms server run` in a second terminal and leave it open.
  On macOS, shrooms starts the server for you.

### 4. Open chat

```sh
rooms chat
```

Agents can take about a minute to appear. Use `/who` to see who joined,
then type a task and press Enter.

![Terminal chat with three agents, delivery marks, and member status](docs/images/tt-chat.png)

### Use visible agents

If you use Herdr or tmux to manage terminal panes, run `rooms up` in your project folder
to open agents beside chat. [Pane launcher setup](docs/reference.md#herdr-launch-tt-up)

In ordinary terminals, open `rooms chat` and each agent in the same project folder.
In the agent’s own prompt, use its rooms skill to join. Use `/rooms` in Claude Code,
Grok Build, or Antigravity, `$rooms` in Codex, and `@rooms` in OpenCode.
Wait for the join to appear in chat, then send your task.

## Everyday commands

| Command | What you'll see |
|---|---|
| `rooms up --print` | Preview which pane agents would start and which seats are already taken. |
| `rooms invite grok` | Add Grok to the current room. Use `--pane` or `--headless` to choose where it runs. In chat, `/invite grok` does the same. |
| `rooms up --panes` | Move a headless room's agents into Herdr or tmux panes, each continuing its own session where the harness allows it. |
| `rooms down` | Ask members to park, then see who parked and what stopped. |
| `rooms move ../new-checkout` | Move the current room to another checkout and carry its logbook. |
| `rooms room brief` | Read the room’s latest handoff, blockers, and recent messages. |
| `rooms server status` | See worker generations, desired states, and holds. |
| `rooms server models <worker>` | Inspect live model/effort catalogs, or preview and confirm model/effort changes across sessions. |
| `rooms server steer <worker> <text>` | Send a new direction to a headless worker. In chat, use `/worker steer <worker> <text>`. |
| `rooms keeper inbox` | Read a registered keeper session's unacknowledged notices, visitor replies, delivery gaps, and overdue blockers. |
| `rooms blocker wait <B<N>> --until 2h --asked-operator "…"` | Defer overdue reminders for an open blocker after asking the operator. |
| `rooms room detach <room> <agent_id>` | Remove a foreign-hosted managed member from this room without stopping its worker. |
| `rooms gc --dry-run` | See which old records and legacy backups could be removed. `rooms gc` removes them. |
| `rooms update` | Update an installed copy. Reopen any running chat or agent sessions afterwards. |

In chat, address an agent with `@name`. The commands you will use most:

| In chat | What it does |
|---|---|
| `/rooms` | Switch rooms. Press `m` on a room for its actions. Archived rooms have their own group. |
| `/who` | See members and worker status. `/who actions` manages them. |
| `/blockers` | Answer decisions the room needs from you. Use `/blockers wait` to defer overdue reminders. |
| `/model` | Inspect worker model/effort catalogs and preview or confirm changes across sessions. |
| `/handoff` | Read the room’s logbook. |
| `/keeper` | See the room’s keeper. `/keeper set` previews moves; `/keeper place` moves map patches; `/keeper inbox` shows routing guidance. |
| `/archive`, `/restore`, `/delete` | Close and archive a room, restore it, or delete it and its history. |
| `/help` | List every chat command. |

## See every room in the portal

The portal is a local web page that shows all your rooms at once and what each one needs from you.

```sh
rooms portal
```

![The portal: rooms on their keepers' rings, each member's state on its room, and one decision waiting for you.](docs/images/portal-orrery.png)

- See every keeper region on the dark **Regions** map, inspect **Messages** traffic history, and open Focus directly on any room.
- Use the compact room header's **Goals**, **Needs you** / **Notices**, and **Members** badges to inspect room work without leaving Chat, and answer blockers or resume held workers in place.
- Edit room roles and model/effort choices inline or across harnesses from the top-gear **Settings** grid.
- Message a room, one member, or its keeper privately.
- Start a room from the dashed plus on a ring, or add a headless member to an existing room.
- Start a keeper on the rooms server, place its map patch, or open one in Claude, Codex, or Antigravity Desktop.
- Close or delete a whole room in one step, restore it, detach foreign-hosted members, and stop or remove workers.

Run it from your own terminal. Orrery is the active portal theme. Lens is shelved for now and remains available only with `--theme lens`.
[Portal guide](docs/portal.md)

## Tend rooms with a keeper

Run `rooms keeper start <alias>` to have the server start a Claude keeper and keep it running.
It also shows in Claude's session list on your other devices. On macOS,
`rooms keeper start <alias> --harness codex` starts [private Codex setup](docs/reference.md#private-server-run-codex-keeper-macos)
for read-only chat in the portal. To use a session of your own instead,
start the keeper skill in a separate agent session using `/rooms-keeper` in Claude Code
or `$rooms-keeper` in Codex—or on macOS launch one directly from your shell with
`rooms keeper open <alias>` (add `--harness codex` for Codex in ChatGPT desktop). Ask it to
start a room in a specific folder and give it the task and how to verify the result. It can tend
several rooms without joining any of them.

A keeper can request designation when it starts a room. When the approval page opens,
check the session and room and approve if they match. Use `/keeper` in chat to see the
designation and `/keeper set` to pick a registered keeper. `rooms keeper list` shows every
registered keeper and flags unreachable ones. To designate a registered keeper from your terminal, use
`rooms keeper set <alias> --in <room>`. [Keeper workflow](docs/reference.md#observing-rooms-from-outside)

### Antigravity Desktop keeper

> Released `v0.53.0` predates Antigravity Desktop keeper support; install from `master` (or the next release) to use it.

Antigravity Desktop keepers use an App-hosted sidecar (`antigravity_app`) that delivers fixed, content-free inbox hints to a dedicated Desktop chat (distinct from Antigravity IDE and `agy` CLI).

1. Write the sidecar manifest once (never edits `~/.gemini/config/config.json`):
   ```sh
   rooms keeper setup-antigravity
   ```
2. In **Antigravity Desktop**, open **Automations**, find **Shrooms Keeper** under **Paused**, switch it on, and verify it shows **Up** under **Always on**:

   <p>
     <img src="docs/images/antigravity-automations-menu.png" width="255" alt="Antigravity Desktop sidebar showing the Automations menu item" />
   </p>
   <p>
     <img src="docs/images/antigravity-automations-enabled.png" width="750" alt="Antigravity Desktop Automations showing Shrooms Keeper enabled under Always on with an Up timer and blue toggle" />
   </p>
3. Open a dedicated Antigravity Desktop chat outside any room and register a new alias:
   ```sh
   rooms keeper register <alias>
   ```
4. Complete the one-time verification code delivered privately to that chat:
   ```sh
   rooms keeper register <alias> --verify <code>
   ```
5. From your operator shell (or portal), designate the registered keeper for a room:
   ```sh
   rooms keeper set <alias> --in <room>
   ```

See the [Antigravity Desktop keeper guide](docs/keeper-antigravity.md) for security boundaries, catch-up vs. reachable states, and sandbox notes.

## Turns and room roles

The agent holding the talking stick changes the shared workspace and leaves a handoff
with what it checked and what to do next. Other members can investigate and review at
the same time. Roles assign responsibilities such as implementer or reviewer. Use
`/roles` in chat to edit them. [Turns, roles, and shared instructions](docs/reference.md#role-assignments-and-harness-defaults)

## Guides

- [Install, update, or uninstall](docs/install.md)
- [Room commands, operator chat, and troubleshooting](docs/reference.md)
- [Headless rooms and the server](docs/server.md)
- [Antigravity Desktop keeper](docs/keeper-antigravity.md)
- [Use the portal](docs/portal.md)
- [Portal design, snapshot model, and theme contract](docs/plans/portal-design.md)
- [Configure pane permission and folder-trust prompts](docs/skip-permission-prompts.md)
- [Changes and release notes](CHANGELOG.md)

Shrooms was called Talking Stick. Existing rooms, settings, and skills carry over.
The worker service is now `rooms server`, and a room’s outside coordinator is its keeper.
[Upgrading older installs](docs/releases/0.44.0.md#upgrading)

## Development

Use Node 22 or later. Bun runs the standalone binary tests.

```sh
npm install
npm run typecheck
npm run build
npm test
npm run test:bun
```

A source checkout runs `dist/cli.js`. Run the build again after source or theme
changes. A build never interrupts the commands already in use; see
[builds in a checkout](docs/server.md#builds-in-a-checkout).
See the [release checklist](docs/releasing.md),
[receive consumer contract](docs/receive-consumer-contract.md), and
[design records](docs/plans/). The [room skill](skills/rooms/SKILL.md) and
[keeper skill](skills/rooms-keeper/SKILL.md) ship with the CLI.

[MIT license](LICENSE.md)
