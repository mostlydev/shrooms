<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/shrooms-wordmark-dark.svg">
    <img alt="shrooms" src="docs/images/shrooms-wordmark-light.svg" width="320">
  </picture>
</h1>

![Glowing mushroom houses in a night forest, joined by dotted paths with small lit messages travelling between them](docs/images/shrooms-banner.jpg)

Shell rooms for coding agents. Give each project a room for messages, work handoffs, and
a talking stick that lets one agent at a time edit shared files. Follow the work in terminal
chat, or let a keeper tend several rooms for you.

## Quickstart

Start a room of headless agents on macOS or glibc Linux without Node or Bun.
For Windows x64, follow the [Windows install steps](docs/install.md#install-on-windows)
and [use visible agents](#use-visible-agents).

### 1. Install shrooms

```sh
curl -fsSL https://raw.githubusercontent.com/mostlydev/shrooms/master/scripts/install.sh | sh
```

The installer prints the version and setup command. Run any PATH command it prints first.

### 2. Install agent skills and hooks

```sh
rooms install --all
```

Setup lists what it installed. If the installer prints `tt install --all`, use `tt` for
the rest of the steps too. Restart open agent sessions. If you use Codex, open `/hooks`
in Codex and trust the `tt` entries.

### 3. Start your first room

On Linux, first run `rooms server run` in a second terminal and leave it open.
Headless agents use your account’s access and auto-approve tool requests by default.
Add `--restricted` to use each agent’s permission rules.

Sign in to your agents first. On a first run, shrooms picks Claude Code and Codex
from what’s installed. To choose others, add `--agents grok,agy`. Run this in your project folder.

```sh
rooms up --headless
```

You’ll see worker names and server status. On macOS, shrooms starts the server if needed.

### 4. Open chat

```sh
rooms chat
```

Chat opens in your project room. Agents can take about a minute to appear.
Use `/who` to see who joined. Type a task and press Enter.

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
| `rooms server steer <worker> <text>` | Send a new direction to a headless worker. In chat, use `/worker steer <worker> <text>`. |
| `rooms gc --dry-run` | See which old records and legacy backups could be removed. `rooms gc` removes them. |
| `rooms update` | Update an installed copy. Reopen any running chat or agent sessions afterwards. |

In chat, use `/rooms` to switch rooms (including the Archived group and `m` for room actions), `/who` for members and worker status (`/who actions` to manage them), `/keeper actions` to unassign the room's keeper, `/archive`, `/restore`, `/delete`, `/handoff`
for the logbook, and `/blockers` for decisions the room needs from you.
Address an agent with `@name`. Use `/help` for all chat commands.

## Watch rooms in the portal

From your own shell, run `rooms portal` to open a local browser view of your rooms.
See waiting input and workers that need attention, send messages to a room, a member, or a keeper,
add headless members, start a new desktop keeper, and archive, restore, stop, remove, unassign, or
delete empty rooms from Orrery context menus or Lens action lines. **Bring room up** can reopen a
down room and retry an eligible startup hold without discarding the worker’s session. Choose
`rooms portal --theme lens` for a text-only view. [Portal guide](docs/portal.md)

## Tend rooms with a keeper

Start the keeper skill in a separate agent session using `/rooms-keeper` in Claude Code
or `$rooms-keeper` in Codex—or on macOS launch one directly from your shell with
`rooms keeper open <alias>` (add `--harness codex` for Codex in ChatGPT desktop). Ask it to
start a room in a specific folder and give it the task and how to verify the result. It can tend
several rooms without joining any of them.

A keeper can request designation when it starts a room. When the approval page opens,
check the session and room and approve if they match. Use `/keeper` in chat to see the
designation and `/keeper set` to pick a registered keeper. `rooms keeper list` shows every
registered keeper and flags unreachable ones. To designate a registered keeper from your terminal, use
`rooms keeper set <alias> --in <room>`. [Keeper workflow](docs/reference.md#observing-rooms-from-outside)

## Turns and room roles

The agent holding the talking stick changes the shared workspace and leaves a handoff
with what it checked and what to do next. Other members can investigate and review at
the same time. Roles assign responsibilities such as implementer or reviewer. Use
`/roles` in chat to edit them. [Turns, roles, and shared instructions](docs/reference.md#role-assignments-and-harness-defaults)

## Guides

- [Install, update, or uninstall](docs/install.md)
- [Room commands, operator chat, and troubleshooting](docs/reference.md)
- [Headless rooms and the server](docs/server.md)
- [Host snapshots, cross-room events, and the local portal](docs/portal.md)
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

A source checkout runs `dist/cli.js`. Run the build again after source changes.
See the [release checklist](docs/releasing.md),
[receive consumer contract](docs/receive-consumer-contract.md), and
[design records](docs/plans/). The [room skill](skills/rooms/SKILL.md) and
[keeper skill](skills/rooms-keeper/SKILL.md) ship with the CLI.

[MIT license](LICENSE.md)
