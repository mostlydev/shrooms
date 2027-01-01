# Talking Stick reference

Full command surface, delivery semantics, identity resolution, and install behavior.
Start with the [Quickstart](../README.md#quickstart) or the [installation guide](install.md).

## Contents

- [Command reference](#command-reference)
- [Room paths and launchers](#rooms-and-paths)
- [Observing rooms from outside](#observing-rooms-from-outside)
- [Room navigator](#room-navigator)
- [Out-of-band messaging](#out-of-band-messaging)
- [Waking idle agents](#waking-idle-agents)
- [Native event delivery](#native-event-delivery)
- [Operator chat](#operator-chat)
- [Shell prompt](#shell-prompt)
- [Editable collaboration instructions](#editable-collaboration-instructions)
- [Install behavior per harness](#install-behavior-per-harness)
- [CLI identity](#cli-identity)
- [Design highlights](#design-highlights)
- [Storage](#storage)

## Command reference

`rooms` and `tt` are the same program. This reference writes `tt`, the name agents, hooks and
scripts use; type `rooms` instead if you prefer. `rooms --help` groups the commands into managing
rooms, working inside a room, and setup.

```text
tt --version                                              # print the installed version
tt whoami [--explain]                                     # show the resolved CLI identity
tt prompt [--format FORMAT] [--json]                      # this folder's room for a shell prompt; nothing outside a room
tt prompt init <zsh|bash|fish>                            # print the shell setup that shows it
tt list [path]                                            # rooms whose scope covers the path, most specific first
tt roles [show] | set <agent|harness> <roles|none|clear> | default <harness> <roles|none|clear> [--in ROOM]
tt room create [path] [--name NAME]                       # declare a room boundary (.talking-stick/room.toml)
tt room ensure <path> [--name NAME]                       # declare it unless already declared; same room either way (for launchers)
tt room list [path]                                       # this repository's rooms, live agents in each, current marked
tt room list --all                                        # every room on this host with live or lost members, open goals, or open blockers, most recent activity first
tt room brief [room] [--limit N] [--before SEQ]           # room holder, members, last turn handoff, logbook, notes, and messages
tt room ask <room> --to <agents|room> <body...> [--stdin] [--request-key KEY]
tt room replies <request-id> [--after SEQ] [--limit N] [--timeout S] # read answers; --timeout waits up to 60s
tt down [ROOM|SET] [--set SET] [--print] [--timeout D] [--cancel] # shut down a room or saved set; tt room down is an alias
tt move <new-path> [--print] [--timeout D]              # move the current room; tt room move is an alias
tt park --attempt ID --git-state clean|dirty|unknown --unpushed REF|none [--status TEXT] [--next-action TEXT]
tt set list | show <name> | remove <name> [--json]        # list, inspect, or remove saved room sets
tt liaison set <agent> | clear [--in ROOM]                # pin or clear the member answering room-wide outside questions
tt keeper inbox [--limit N] [--timeout 30] [--json]       # read outstanding deliveries for this keeper session
tt keeper list [--json]                                   # every keeper inbox: live or UNREACHABLE, last ack, rooms and sets it keeps
tt keeper register <alias> | unregister <alias>           # register or remove a native keeper inbox outside rooms
tt archive <room> [--confirm TOKEN]          # close the room and retain its history
tt restore <room>                             # restore the exact archived room
tt room list --archived                       # list archived rooms
tt keeper open <alias> [--harness claude|codex] [--print] # operator shell: open a desktop session ready to register as that keeper
tt keeper start <alias> --harness codex [--model <id>] # macOS operator only, private read-only session
tt keeper sign-in <alias>              # operator terminal only, private Codex device login
tt keeper start <alias> [--model <id>] [--restricted|--full] [--no-remote] # operator shell: start a Claude keeper on the server; it registers itself
tt keeper remote <alias> on|off  # operator shell: toggle Remote Control on a running server-run Claude keeper
tt keeper stop <alias> | restart <alias>                  # operator shell: stop a server-run keeper and remove its inbox, or restart it in the same session
tt keeper set <alias> [--in ROOM] | show [--in ROOM] | clear [--in ROOM]
tt keeper set <alias> --set SET | show --set SET | clear --set SET
tt msg reply <request-id> <body...> [--stdin]             # answer a visitor's question
tt msg handoff <request-id> --to <agent>                  # move a visitor's question its recipient has not received
tt room adopt [path] [--name NAME]                        # declare an existing nested room, keeping its id
tt room detach <room> <agent_id> [--confirm TOKEN]        # remove a foreign-hosted member without stopping its worker
tt room idle-wait --episode <key> --goals <G1,...> --blockers <B1,...> <reason>  # pause silent idle rechecks while waiting on unchanged human decisions
tt room remove [room] [--confirm TOKEN]                   # close and delete a room and its declaration
tt join [path] [--in ROOM] [--force-new]                  # join the room for path (--force-new is deprecated)
tt leave [path]                                           # leave the room for path
tt wait [path] [--timeout 110s] [--park|--claim] [--after N]  # ownership + events; saved cursor by default
tt standby [path] [--wake cmux|manual]                    # return immediately; wake later on directed action
tt try [path] [--park|--claim] [--after N]                # non-blocking claim/event check
tt state [path] [--all]                                   # compact room state; --all shows older rows
tt health [path] [--verbose|--all]                        # concise safety/action check
tt status [path] [--verbose|--all]                        # alias for health
tt status <set> | tt status --set <set> [--json]          # read-only live view of every room in a saved set
tt events [path] [--all] [--after N] [--limit N] [--wait|--follow] [--read] [--event TYPE[,TYPE]] [--target self|any|agent]
tt chat [path] [--in ROOM] [--history N] [--events] [--fullscreen] [--mouse|--no-mouse] [--theme lantern|tide|dusk]
tt up [--agents claude,codex,grok,agy,opencode [--save [--room]] | --choose] [--path DIR] [--in ROOM] [--new-tab|--new-workspace] [--print] [--timeout 120s] [--json] # experimental Herdr/tmux launcher
tt up --headless [DIR] [--path DIR] [--agents claude,codex,grok,agy,opencode] [--prefix NAME] [--restricted] [--print] [--json] # headless workers on the rooms server
tt up --panes [DIR | --path DIR] [--in ROOM] [--new-tab|--new-workspace] [--timeout D] [--print] [--json] # reopen this room's headless sessions in panes (alias: --pane)
tt up <DIR...> --save <SET> [--agents ...] [--restricted] [--print] [--json] # save a room set and start its rooms headlessly
tt up <SET> | --set <SET> [--agents ...] [--restricted] [--print] [--json] # start every room in a saved set headlessly
tt invite <harness> [--in ROOM] [--headless|--pane|--panes] [--model M] [--restricted] [--print] [--json] # add one harness to an open room (alias: tt room invite)
tt invite <harness> (--in SET | --set SET) [--model M] [--restricted] [--print] [--json] # invite one harness headlessly across a saved set
tt msg send <recipient[,recipient...]|room> <body...> [--interrupt] [--stdin] [--attach IMAGE]... [--path DIR]
tt msg recv [--wait|--follow] [--from agent] [--after N] [--target self|any|agent] [--path DIR]
tt ack <delivery-token> [--json]                          # acknowledge a native delivery envelope
tt kick <agent_id> [path] [--reason TEXT] [--force]      # revoke a room membership
tt kick <agent_id> [path] --stop [--print | --confirm TOKEN | --stop-shared TOKEN]
tt instructions show [path] [--harness claude|codex|antigravity|grok|opencode|all] [--scope effective|bundled|user|project]
tt instructions edit [path] [--user|--project]            # edit user or project prompt
tt instructions update [path] [--user|--project] [--replace]
tt instructions reset [path] (--user|--project)           # delete a user or project prompt
tt release [path] (--status TEXT --next-action TEXT | --stdin)   # normal turn handoff
tt pass [path] (--status TEXT --next-action TEXT | --stdin)      # pass/end your turn
tt assign <target|next> [path] (--status TEXT --next-action TEXT | --stdin) [--operator-requested]
tt take [path] [--reason TEXT] [--operator-requested]     # deliberate claim when the holder is gone/stuck
tt takeover [path] [--reason TEXT] [--operator-requested] # alias for take
tt notes add <body> [--turn N] [--path DIR] [--stdin]     # leave an async note
tt notes list [--all] [--after ID] [--limit N] [--path DIR]
tt goal add <brief> --done-when CRITERION [--in ROOM] [--set-goal SG<N>] [--stdin]
tt goal add <brief> --done-when CRITERION --set <set> [--stdin]
tt goal list [--all] [--in ROOM | --set <set>]
tt goal show <G<N> | SG<N>> [--in ROOM]
tt goal edit <G<N>> [<brief> | --stdin] [--done-when CRITERION] [--in ROOM]
tt goal follow <G<N>> <request-id> [--in ROOM]             # remind its worker to report to the keeper who asked
tt goal unfollow <G<N>> [--in ROOM]
tt goal close <G<N>> <done|failed|withdrawn> <evidence or reason> [--in ROOM] [--stdin]
tt goal close <SG<N>> <done|failed|withdrawn> <evidence or reason> [--force] [--stdin]
tt handoff [--in ROOM]                                    # request a room handoff story from live agents (each other live agent if run by a member)
tt handoff add --stdin [--in ROOM] [--snapshot ID]        # save your own room handoff story
tt handoff show [room] [--in ROOM] [--snapshot ID]        # assemble logbook text (or structured JSON with requested + stories) from private SQLite
tt handoff clear [--in ROOM]                              # clear the active room handoff
tt handoff export <new-directory> [--in ROOM] [--snapshot ID] # write CONTEXT.md and separate per-member Markdown files to a new directory
tt handoff import <directory> [--in ROOM]                 # import an exported handoff bundle into this room
tt blocker add <facts and question> [--goal G<N>] [--stdin] [--in ROOM]  # raise a decision for the room
tt blocker list [--all] [--in ROOM]                        # open items by default (includes age and wait state)
tt blocker wait <B<N>> --until <duration|ISO> --asked-operator "<reason>" [--in ROOM]  # defer overdue reminders after asking the operator
tt blocker withdraw <id> <reason> [--stdin] [--in ROOM]    # clear a stale item
tt msg send room --resolves <id> <answer>                  # close an item from inside
tt room send <room> --resolves <id> <answer> [--stdin]     # close an item without joining
tt install <harness...|herdr> | --all [--print] [--copy] [--link] [--replace] [--no-guard]
tt uninstall <harness...|agents|herdr> | --all | --shared [--print]
tt update [--print] [--manager npm|pnpm|yarn|bun]
tt server status | approvals [show <approval-id>] | logs [--lines N]
tt server model <worker> [<model>|--default|--cancel] [--mode next-turn|restart|fresh] [--yes]
tt server models (<worker> | --harness H) [--model ID] [--effort LEVEL] [--reset-model] [--reset-effort] [--except W1,W2] [--retry OLD] [--confirm NEW]
tt server models <worker> --refresh-catalog
tt server models --result ID
tt server gc --dry-run
tt server add <worker> --harness claude|codex|grok|agy|opencode --cwd PATH [options]
tt server pause|resume|stop|remove <worker>
tt server restart <worker> [--fresh]
tt server run | install | uninstall | migrate
```

`[path]` defaults to the current working directory. Pass it only when you intentionally
want a different room.

`--in ROOM` (or the `TT_ROOM` environment variable) names a room explicitly for `join`,
`wait`, `try`, `standby`, `take`, `chat`, `state`, `health`, `events`, `msg`, `notes`,
`release`, `pass`, and `assign`. `ROOM` is a room id, an absolute room path, `root`
(the repository's root room), a short name (`api` or `#api`), or a path suffix
(`web/api`). Selectors match one open room, with the declared-path exception below.
`--in` wins over `TT_ROOM` for that one
command. `tt chat #api` is shorthand for `tt chat --in api` (quote `#api` in shells where
`#` starts a comment).

A room closes when the last agent and live chat console leave. A later session may have a
different room ID. With `TT_ROOM` or `--in`, `tt join` and `tt chat` reopen a closed room
when the selector is the absolute path of its declaring directory. IDs and short names
only select open rooms. To launch an agent pinned to a declared directory, set
`session_dir` to that directory and run the following (requires `jq`).

```sh
room=$(tt room ensure "$session_dir" --json) &&
  pin=$(printf '%s\n' "$room" | jq -er '.pin') &&
  TT_ROOM="$pin" codex
```

`tt room ensure` is safe to run on every launch. It declares the directory only if it has no
`.talking-stick/room.toml`. It never rewrites an existing declaration. A `--name` that
differs from the declared one is an error, and so is a declaration that cannot be read.
Content tt does not understand comes back as a `warning`. `pin` is the declared directory,
the path to set in `TT_ROOM`. `room_path` is the room's identity. In a linked worktree,
`room_path` is keyed by the main checkout and may not exist on disk, so pin `pin`, not
`room_path`. A room pinned this way has a stick independent of any enclosing room.
In `tt chat`, use `/rooms` to find it or `/go <dir>` from a room in the same repository
to open a declared directory, even before the agent joins.
To open a console directly on the launcher's pin, run `tt chat --in "$pin"`. An inherited
`TT_ROOM` takes precedence over a positional path. `--in` overrides the inherited pin.

Help flags are always read-only. `--help` and `-h` take precedence over command execution,
even for stateful commands such as `wait`, `release`, `assign`, `notes add`, or `msg send`;
they do not join rooms, claim turns, spawn guardians, write events, or update session state.

Installer-managed standalone releases check for newer stable versions at most every 24–30 hours at human,
interactive startup (for example `tt chat`), install under a per-install lock, then ask you to restart
before the command opens the database. Agent RPCs, hooks, JSON/redirected output, `--print`, and
development checkouts never auto-install. `TT_NO_AUTO_UPDATE=1` disables automatic checks.
The version check runs through `curl` with a five-second network deadline. The installer gets
up to two minutes. Failures go to stderr and leave the command usable.
Previous release directories remain available for running processes. Explicit and automatic updates
share the same lock. Automatic installs keep any npm copy without prompting.


Running chats show an unobtrusive footer notice when a newer release is available, or
“installed · restart chat” only when the active install on disk is newer than the running
process. Live chats never install updates. Startup and chats share a cache under the data
directory and a cross-process lock. The public CDN checksum manifest is checked at most
once every 24 hours plus up to 6 hours of jitter, including failed attempts; no GitHub API
polling is added. Local footer refreshes do not imply network requests. Scroll/completion
hints outrank the notice. The notice yields to the room: it shows in full only while the
member status keeps at least 40 cells, in its short form while it keeps 32, and otherwise not
at all. The status keeps the stick holder and compresses other members to `+N`. Copies that no
installer manages (Windows and hand-extracted archives) say `available · download from GitHub`
instead, never `installed`; download the next archive from
<https://github.com/mostlydev/shrooms/releases>. Development checkouts linked with
`npm link` show no notice. `TT_NO_AUTO_UPDATE=1` also disables the running-chat check.

On a standalone install, `rooms update` (also `tt update`) reruns the bundled installer.
It keeps the `--install-dir` and `--bin-dir` recorded in `<install-dir>/install-receipt`. For an npm-family install it explains the move to the standalone
binary, then detects how `tt` was installed (npm / pnpm / yarn / bun, including
npm-via-Homebrew/mise/asdf/nvm) and runs the right global-update command. Pass `--print`
to see the inferred command without running it, or `--manager` to override detection.
Running it from a development checkout refuses and tells you to
`git pull && npm install && npm run build` instead.

Human CLI commands use a stable identity like `human:<username>`. When `tt wait`, `tt take`,
or `tt takeover` wins the turn, a small background guardian keeps the lease alive until you
release, pass, or assign it. If that guardian's captured harness process appears gone but the
harness has recent `tt` activity, the lease is retained and keeps heartbeating; a process-gone
and silent owner is surrendered as `harness_gone`. Human CLI `take` works without a required
reason so an operator can step into a stuck room quickly; harness-aware CLI takeovers still
require `--reason` unless the command includes `--operator-requested`.

### Shut down a room

Run `tt down` in the room, or name the room from another workspace. It
asks members to report their Git state, waits up to ten minutes by default,
and then stops the processes it can verify. The summary includes missing park
reports, dirty work, unpushed refs, and any stops that still need verification.
Queued server stops are pending until the process exits. Files, branches,
and the room transcript remain available.

Use `--print` for a preview, `--timeout 90s` to change the wait, or
`--cancel` while the room is still collecting reports. Repeating the shutdown
command resumes the same attempt. Watch progress in the chat footer, `/who`,
or `/rooms`. You can open a down room in chat to inspect its transcript and
stop reports. Run `rooms up` with its normal pane or headless options to
bring the room back.

### Move a room

Run `rooms move <new-path>` in the source room. The destination must be a
separate Git checkout with shared history and the same room path inside the
checkout. `--print` shows the destination and launch roster without starting
the move.

The move shuts down the source, carries its declaration, logbook and keeper
designation, then starts the verified roster in the destination. Headless
workers use fresh sessions with their saved launch settings. If both checkouts
produce the same worker ID, the move keeps the stopped worker's ID and generation
history. Pane workers use
the existing pane launcher and require a Herdr or tmux pane. A destination
conflict or an unverified source stop leaves the destination unstarted. The
same move command resumes after an interrupted launch. On a join timeout, the
summary names each pane agent still waiting to enroll and flags a possible
[first-time workspace trust prompt](skip-permission-prompts.md#automatic-workspace-trust-for-pane-launches).
The summary also includes reported dirty work and unpushed refs in the original
checkout.

In chat, the source and destination show the move in the transcript. Use
`/rooms` to open the destination across checkouts and `/handoff` to read the
inherited logbook stories. The source remains down.

### Invite a harness

Run `rooms invite <harness>` (or `tt room invite <harness>`) to add one harness
(`claude`, `codex`, `grok`, `agy`, or `opencode`) to an already open room
without re-running `rooms up`. Pass `--in <room>` to target a room from outside
its checkout, `--model <model>` to pick a model, `--restricted` for standard
harness permission rules on headless workers, and `--print` to preview without
starting anything.

Inside Herdr or tmux, `rooms invite` opens a pane by default; outside a pane
host it starts a headless worker and says so. Pass `--headless` or `--pane` to
choose explicitly (`--pane` refuses outside a pane host). The command refuses
when the room is closing, down, or closed, or when that harness already has a
live member or an active/starting headless worker in the room.

In chat, use `/invite <harness> [--model M] [--headless | --pane] [--restricted]` to invite directly, or choose **Invite…** in
`/members` and select a harness. The invite starts immediately using the same
pane or headless selection as the CLI unless overridden by `--headless` or `--pane`.
Headless Grok workers accept `--model`; Antigravity still rejects `--model` at add (switch its model after it starts).

### Saved sets

Save a named list of workspace directories (up to 16) with `rooms up <dir1> <dir2> --save <name> [--agents ...] [--restricted] [--print]`. Set names use lowercase letters, digits, `_`, and `-` (up to 48 characters, no `/`, `\`, `.`, or spaces). Each directory is resolved with `realpath` and deduplicated by room identity at save time; missing directories fail before anything is saved or started, and `--print` previews without writing to the database. Starting multiple directories or a glob without `--save <name>` or `--print` is refused.

Once saved, the same verb family accepts a saved set name or `--set <name>`:

- `rooms up <set>` (or `rooms up --set <set>`): starts every room in the set headlessly, prints the resolved directory list and per-room outcomes, continues across individual room failures (exiting non-zero on any failure), and never asks a per-room keeper question. From a native harness it asks at most one set-wide keeper approval after every launch is done (see [Set keeper](#set-keeper-rooms-keeper-set-alias---set-set)). An unreadable or unmigrated server roster refuses the whole set upfront. `rooms up <dir1> <dir2>` without `--save` has no set to approve and asks nothing.
- `rooms down <set>` (or `rooms down --set <set>`): shuts down every open room in the set, continues across individual failures, and skips already-down rooms on retry without creating a second shutdown attempt.
- `rooms invite <harness> --in <set>` (or `--set <set>`): invites `<harness>` headlessly across the set, skipping rooms where that harness already occupies a seat. Like `rooms up <set>`, it asks at most one set-wide keeper approval afterwards.
- `rooms set list | show <name> | remove <name>`: inspects or removes a saved set definition without touching directories, rooms, or running workers. `show` lists the set's keeper state and ends with a pointer to the live view. `remove` drops the set's keeper approval and says so; rooms keep the keepers they were designated.
- `rooms status <set>` (or `rooms status --set <set>`; `health` takes the same arguments): the live view, described below.
- `rooms goal add|list|show|close` with `--set <set>` / `--set-goal SG<N>`: set goals and progress rollup across the set's rooms, described below.
- `rooms move <new-path>`: rejects a saved set name as destination, refuses in preflight if `<new-path>` collides with another member in the same set, and atomically updates `room_set_members` when the move finishes.

When a bare argument matches both a saved set and a directory on disk (or an open room selector on `down` / `invite --in`), the command refuses with `ambiguous_target` and tells you to pass `./<arg>` (or `--in <room-id>`) for the room or `--set <arg>` for the set. In `tt chat`, `/rooms` renders saved sets as collapsible group headers (`Enter` toggles a set header or opens a member room).

#### Set status (`rooms status <set>`)

`rooms status <set>` reads every room in a saved set, in the set's saved order, without joining, opening or starting anything and without writing to the database. With no argument or a path, `rooms status` is still the single-room health card; only a bare name that is a saved set, or `--set <set>`, selects the set view, and a name that is both a saved set and a directory refuses with `ambiguous_target`. For each room it shows:

- the folder, the room id, and whether the room is `open`, `down`, `not open yet`, or its folder is missing on disk (a member saved before its room existed is matched by path);
- who holds the stick, and each member with its harness and liveness (`live`, `inactive`, `gone`);
- open goals (id and brief) and open blockers (id and first line);
- every headless worker recorded for that room, including held, stopped and exited ones: worker id, harness, desired state, latest generation and its state, and for a held worker its hold reason and the one command that clears it (`fix: tt server resume <worker>`, `tt server restart <worker> --fresh`, or for `folder_missing` restoring the folder).

The first line sums it up: rooms open / total, agents live, workers held, open blockers. The next line is the set's keeper state (`Keeper: <alias> approved since <time>`, `Keeper: no keeper approved`, or `Keeper: <alias> · approval needs renewing: N new folder(s)` followed by the new paths and the renew command), with a count of rooms kept by another keeper. If the server's worker roster cannot be read or needs migration, rooms, members, goals and blockers are still shown and one line says the workers could not be read and which command to run (`tt server status` or `tt server migrate`). The command exits 0 unless the set does not exist. The same state prints the same bytes; the text view shows no relative times.

`--json` prints `{ kind: "set_status", set, set_goals: [...], rooms: [...], workers_problem, summary }`. The top level also carries `keeper` (the same object as `rooms keeper show --set <set> --json`). Each room is `{ position, name, canonical_path, folder_exists, room_id, state: "open"|"down"|"not_open"|"missing", lifecycle, stick: { owner, reserved_for, room_state }, members: [{ agent_id, kind: "agent"|"console", harness, live, status, process_liveness }], goals, blockers, workers }`, with goals and blockers as the full objects `tt goal list` and `tt blocker list` return. `workers` is `[{ worker_id, harness, cwd, desired, generation, generation_state, generation_ended, state, hold_reason, remedy, start_error?, start_remedy? }]`, or `null` when the roster could not be read. `summary` is `{ rooms_total, rooms_open, agents_live, workers, workers_held, open_set_goals, open_goals, open_blockers }` (`workers` and `workers_held` are `null` when unreadable).

In `tt chat`, `/set [name]` shows the same view as a panel: the keeper line (in the warn color when the approval needs renewing), then open set goals and rollup, then one selectable row per room; held workers and their fix stand out in the warn color. `Enter` switches to an open room or opens a not-open one from its folder, and `Esc` closes. With no name and one saved set, `/set` shows it; with several, it lists them to pick from; with none, it says how to save one. Inside a room, `/goals [all]` lists that room's goals and any `→ SG<N>` set-goal link.

#### Set goals (`rooms goal ... --set <set>`)

A set goal carries a globally unique `SG<N>` id, brief, completion criterion, and explicit closure evidence. Room goals link to an open set goal with `--set-goal SG<N>` (validated so the room belongs to that set); progress rolls up in `rooms goal show SG<N>`, `rooms status <set>`, and chat `/set`:

- `rooms goal add <brief> --done-when CRITERION --set <set> [--stdin]`: creates a new global `SG<N>` goal on `<set>`.
- `rooms goal add <brief> --done-when CRITERION [--in ROOM] --set-goal SG<N> [--stdin]`: links a room goal to `SG<N>` (shows as `G<k> → SG<N>` in `tt goal list|show`, `tt room brief`, `/goals`, and `/set`).
- `rooms goal list [--all] --set <set>` and `rooms goal show SG<N>`: lists or inspects set goals with rolled-up counts (`done/total`, `open`, `failed`, `withdrawn`, `outside_set`, `rooms_with_goals / rooms_in_set`) and linked room goals in deterministic set order.
- `rooms goal close SG<N> <done|failed|withdrawn> <evidence> [--force] [--stdin]`: set goals are closed explicitly and never auto-closed. Closing with open child room goals is refused by default (listing them); `--force` closes the set goal while surfacing still-open child goals untouched.
- Removing a set (`rooms set remove <set>`) refuses while open set goals exist. Once closed, removing the set preserves closed `SG<N>` records and linked room-goal evidence (`rooms goal show SG<N>` stays readable); recreating the same set name later starts clean with fresh global `SG<N>` ids. Re-saving a set without a room preserves existing links and marks them `room no longer in set` in rollups.

### Herdr launch (`tt up`)

A room has one seat per harness, whichever way the agent was started. `tt up`, `tt up --headless`
and `tt invite` share one census and one per-room launch lock. A harness that already has a live
member in the room, or a headless worker for it, is skipped with a line naming the occupant, and
the other agents still start. A headless worker keeps its seat while it is desired-running (even
when held), paused, or stopped with a process that has not exited yet; for a held or paused worker
the line also gives the command that brings it back. Only a stopped worker whose process has ended
frees the seat. `--print` reports the same skips. A worker is counted for the deepest existing room
that contains its folder, so a room nested inside another keeps its own seats. When the worker
roster cannot be read, or its state still has to be migrated, nothing new is started: the launch or
invite says so and points at `tt server status` or `tt server migrate`.

#### Move a headless room into panes (`tt up --panes`)

`tt up --panes` (or `--pane`) stops each headless worker of the room and reopens that same
conversation in a Herdr or tmux pane. Run it from a pane; it asks no questions. `--print` lists
every stop, pre-trust step and pane command and changes nothing. `--panes` and `--headless` are
mutually exclusive, and saved sets are refused: run it in each room with `--path DIR`.

- It takes the room's launch lock first. A harness that already has a live pane member is skipped
  and its worker keeps running.
- Before anything stops, the pane host and every pane launch are checked. If a check fails,
  nothing is stopped.
- Only workers of this room move, and only with the session their latest generation recorded.
- Each step is recorded in the server's audit log before it happens. While a move is in flight,
  it holds the harness seat, so `tt up`, `tt up --headless` and `tt invite` start nothing for it.
  Running `tt up --panes` again finishes or reports an interrupted move; it never resumes a
  session twice or opens a second pane.
- The worker is stopped with reason `pane_handoff`. That is not a room departure, so
  `tt server resume <worker>` later continues the same conversation.
- No pane opens until the worker's exact process is gone. If it has not exited within
  `--timeout` (default 45s), that harness is left stopped with no pane, and the line names
  `tt server resume <worker>` or a rerun.
- Claude (`claude --resume <id>`), Codex (`codex resume --no-daemon <id>`) and OpenCode 2.4+
  (`opencode --standalone --session <id>`) resume the same session. Grok and Antigravity open a
  fresh session, and the output says `fresh` and why: the id their headless worker records is not
  proven to be the one `grok --resume` or `agy --conversation` accepts. A worker with no session
  yet also opens fresh.
- If the pane definitely did not open (no pane was created, or it is gone without having run the
  agent), the same worker runs headless again. If a pane might hold the session, the worker stays
  stopped and the line names the pane to check.
- A resumed pane whose agent has not rejoined is reported with the same join-window line as
  `rooms move`. `tt chat` shows one line per agent for the move, and `/who` shows a worker that
  is moving as `moving to a pane`.
- Each harness's folder trust is marked for the worker's folder just before its pane opens, as pane `rooms up` does; `--print` shows what would be marked and writes nothing. A folder you marked untrusted stays untrusted.

Experimental. The invoking pane becomes chat; agent panes split to its right with equal shares of
the side column. `--print` previews the selected agents and where that choice came from;
`--new-tab` or `--new-workspace` opens a separate tab or workspace.

In Herdr, install its session integrations for the agents you will launch, for example
`herdr integration install claude` and `herdr integration install codex`. These let Herdr report
each pane's session ID. `tt up --print` reports missing or unverified integrations. tmux needs
no Herdr integration. On Windows, join confirmation also needs access to process details through
PowerShell/CIM. If the shell cannot read a process's creation time, that join stays unconfirmed.
An agent that joins and matches its pane by session and process, but recorded no process start
time on any platform, is reported once as `joined_unverified`. It counts as joined, never holds
the wait and is not a failure.

On macOS and Linux, `tt up --agents opencode` uses a private server for OpenCode 2.4 and later
2.x releases. It runs the exact executable on the launcher's `PATH`, so put the V2 executable
ahead of any V1 wrapper. Herdr does not need its OpenCode session integration in this mode:
the launch record identifies the exact conversation, and confirmation checks that the joined
member's private server belongs to the foreground OpenCode client in the pane. The old path for
OpenCode V1 is unchanged. Use `tt up --print --agents opencode` to check the selected mode.

Which agents start, first match wins:

1. `--agents claude,codex`.
2. The choice saved for this room.
3. The choice saved for every room.
4. Claude and Codex, whichever have both an executable on `PATH` and an installed Talking Stick
   skill. Antigravity, Grok and OpenCode start only when chosen.

The first plain `tt up` in a terminal, with nothing saved, asks which agents to start if
multiple agents are launchable or if a launchable agent is outside the default pair.
The prompt lets you save the choice for every room or only this one.
It never asks under `--json`, `--print`, a redirected terminal, or a shell that looks like an
agent's (it prints a note instead). `tt up --choose` asks again; `tt up --agents a,b --save`
saves without asking, and `--save --room` saves for this room only. Saving for every room drops
this room's own choice, so the new one applies here too. Choices live in `launch.json` in the
data directory, with rooms keyed by their path. A saved agent that is no longer installed asks
again in a terminal; elsewhere it is skipped with a note (stderr, or `next_steps` under `--json`),
never replaced by another.

- Pane creation stays ordered; independent Herdr agent startups overlap. Each agent receives
  the skill bootstrap prompt only after its own startup succeeds, and its join to the exact room is verified.
  tmux already submits startup commands without waiting for readiness. Cancelling startup kills
  its outstanding Herdr CLI children; inspect recorded panes before retrying an uncertain start.
  `--timeout 120s` bounds that join observation in addition to each startup timeout.
  When the invoking pane becomes chat, `tt up` waits at most 15 seconds for joins, then opens
  chat. An agent that has not joined by then is reported as still starting, not as a failure, and
  appears in the chat transcript when it joins. `--json`, a redirected terminal, an agent's shell,
  `--new-tab`, `--new-workspace`, `tt invite --pane`, `tt move` and an explicit `--timeout` keep
  the full wait (120 seconds by default) and report agents that never joined as timed out.
- Panes start in the directory you launch from and are pinned to one room (`TT_ROOM`, and
  `tt chat --in` for the console): the room an ordinary `tt join` there selects, or the one named
  with `--in`. A room that does not exist yet is created only after preflight passes.
  Reusing a pane whose inherited `TT_ROOM` points to a closed or deleted room falls back to
  the launch directory. An explicit `--in`, an ambiguous room name or a storage failure
  still stops the launch.
- Progress, including the created tab or workspace and the join wait, goes to stderr; JSON results
  stay on stdout. `--json`, redirected terminals, and harness tool calls report chat as ready and
  print a `tt chat --in` step instead of attaching chat. Current-tab splits keep focus; a requested
  new tab or workspace is shown after startup.
- An explicit `rooms up` reopens a down room and cancels a shutdown in progress.
  Already-live room members keep their seats. An unjoined pane from a previous launch
  is reported by pane ID and does not block a fresh launch. `--forget` is a deprecated no-op.
- In a down room, `/up` in chat reopens the current room for joins. An explicit `tt join`
  from an unmanaged session can also reopen a down room, including from a plain
  terminal. Managed workers and normal wait calls cannot reopen a room. An agent
  that survives shutdown can bring the room back by joining later.
- Codex starts with `--no-daemon` so its tools and hooks keep the new pane's process identity for
  join verification. Escape in chat interrupts an active Codex turn in that pane through Herdr after
  matching its session and process. Grok stays unconfirmed when Herdr omits its session identity.
- Plain tmux works too: outside Herdr, `tt up` run in a tmux pane drives tmux instead. A Herdr
  workspace becomes a tmux session and a tab becomes a window; `--print` shows the same steps.
  Agents are started by typing their command line into a fresh pane, which tt usually labels with the
  `@tt_agent` pane option. tmux cannot detect agents, so a join is verified by the member's harness
  process (and its start time) being a foreground process of that pane's terminal, or by the
  private-server proof for OpenCode V2 described above. tmux has no
  busy/idle signal, so Escape in chat goes to a verified Codex pane without checking whether a turn
  is active. Showing a new session needs an attached client; otherwise select it yourself
  (`tmux switch-client -t <session>`). Requires tmux 3.1 or later.

### Rooms and paths

A workspace maps to a room, so two agents `cd`'d anywhere under the same repository join the
same room automatically. Resolution, first match wins:

1. `--in ROOM` or `TT_ROOM`.
2. An older nested room created with `--force-new` between your directory and the nearest
   declaration (or the checkout root), nearest first. Existing rooms keep their members and
   lease; `tt room adopt` turns one into a declared room without changing its id.
3. A declared room: the nearest directory, up to the checkout root, that contains
   `.talking-stick/room.toml`. Create one with `tt room create packages/api [--name api]`
   and commit the file so every checkout shares the layout. In a monorepo each declared
   package is its own room; undeclared directories use the repository's root room.
4. The repository's root room.

Inside Git a repository is its own root: a room above the checkout (for example at `~/dev`)
no longer absorbs it. Linked worktrees share the main checkout's rooms: a declared room is
keyed by the main checkout path plus its path inside the checkout, so
`<worktree>/packages/api` and `<main>/packages/api` are one room. A worktree whose branch
lacks the declaration uses the root room. Outside Git, a folder still joins the nearest
existing room above it, or the nearest project marker. Marker files directly in your home
directory are ignored for descendant paths, so scratch directories under `$HOME` do not
collapse into one home-scoped room unless you join home itself.

An agent is a member of one room per repository. Joining another room in the same repository
(child, parent, or sibling) moves it there: it leaves the others with a `leave` event
(`reason: "moved to <path>"`), and the join result warns `Left …`. The move is refused with
`holds_turn_elsewhere` while the agent holds or is next for the turn in a room it would leave;
release there first. Chat consoles are observers and are never moved.

`room.toml` accepts `name = "..."` and an optional opaque `id = "..."` that shrooms records for room handoff inheritance across folder moves. Any other content, including the reserved
`channels` and `default_channel` keys, still declares the room, and joins report it. A custom `name` is found by `--in` when the keyed path exists in the main
checkout; for a package that exists only on a linked worktree's branch, use its directory name,
a path suffix, or the room id.

`tt room archive <room>` (also `tt archive <room>`) and `tt room remove [room]` accept a room
id, name, or path. Use the room id if the folder has been deleted. Ended and lost
members are removed and named in the output without a separate confirmation. If members are
running, or a server worker is queued, held, paused, or moving to a pane, the command previews
what will happen and prints the same command with `--confirm TOKEN`.
Confirming tells the members, stops server workers, and removes terminal members
from the room without killing their processes. Archive keeps the stopped workers' records with
the room; after `tt room restore`, start one that had run with `tt server restart <worker> --fresh`,
since its conversation ended when it left the room. While the room is archived, `tt server resume` and `tt server restart` refuse with "The room is archived. Restore it first." Remove deletes the records. If a worker will not stop, the room is left open
and its members are not removed. If the confirmed members, worker state, or runs change, run
the command again to get a fresh preview.

Archive keeps the room's history and can be undone with Restore. Remove deletes that history
(after confirmation if it includes open goals or blockers), removes the room declaration when
present, and detaches chat consoles. It leaves other files in the folder alone.

If a room still holds a live managed member whose running server worker is proven to belong to
another active room, `tt room detach <room> <agent_id> [--confirm TOKEN]` (and the member's
**Detach from room** action in chat and the portal) detaches that membership from the target room
only without stopping, notifying, or affecting the owning room or its worker. Confirmed
`tt room archive <room>` (and portal **Close room**) can likewise detach proven foreign-hosted
members while archiving the room with its history. Permanent deletion (`tt room remove` /
**Delete room**) remains disabled and refused while any live foreign-hosted member is attached.

On the local host, members whose harness process has definitely ended and whose last `tt`
activity was over an hour ago are removed automatically, except the stick holder and reserved
recipient. The hour also runs from the first reading that found the process gone: one such
reading after a long silence only starts it, and a reading that finds the same process
running, or that member's own later `tt` use, cancels it. An idle room is kept while a member is
inside that hour. Unknown or remote process liveness is preserved. For a stuck holder, follow the
takeover eligibility reported by `tt wait`; a single process-gone observation does not
immediately revoke a live lease.

A room that lives for months keeps its history bounded by count, never by age. Room maintenance
deletes a member's delivery batches past its newest 20 once every event in them was read and
nothing still names them, answered visitor questions past a room's newest 100 once every reply
push settled (with their replies), and claimed invites past the latest per harness. Unanswered
questions, unclaimed invites and member tombstones that refuse an ended or removed session are
kept.

### Room goals

`tt join` and a successful `tt take` show a short summary of open room goals and blockers
when it changes for that caller. The line marks blockers the caller raised and is omitted
when nothing is open. In JSON it appears as `open_summary`. In chat, use `/goals` and
`/blockers` to read those items.

After 15 minutes of continuous inactivity in an up room with open goals, the server
checks with the liaison. A queued check alone does not count as progress. After
another 15 minutes without progress or an explained wait, the server escalates
once to the designated keeper. Reopening, resuming, restoring, or cancelling
shutdown starts a fresh idle interval. Reassess any earlier room-wide wait in
`/goals` if the decisions are still pending. Both ends of a move stay quiet
during the move, and the source stays down until reopened.

A goal belongs to the room. Give it a brief and a completion criterion that the
room can test. An outside manager can add a goal without joining the room.

```sh
tt goal add --in api "Verify the setup guide" --done-when "A clean checkout builds using only the documented steps"
tt goal list --in api
tt goal show --in api G1
tt blocker add --in api --goal G1 "May we use a clean build machine? That would let us verify the setup steps."
tt goal close --in api G1 done "Built from a fresh checkout of abc1234 using every documented step."
```

IDs such as `G1` are scoped to the room. `goal list` shows open goals and
`goal list --all` includes closed goals. `goal show` has the full brief,
completion criterion, and any closure evidence. A member or operator can close
a goal as `done`, `failed`, or `withdrawn`. An outside creator can withdraw a
goal it set. Include build results, commit SHAs, or other evidence for an
outcome, and give a reason when withdrawing.

A closure produces one durable `goal_closed` event with the goal ID, status and
evidence. Repeating the same closure returns the same event sequence. Members
can see goal events in their event stream, and the room brief shows recent
closures. Link a blocker to an open goal with `--goal G1`. Resolve or withdraw
linked blockers explicitly when their decision is settled. An open goal keeps
its room available after the last member leaves.

A member, the operator or the designated keeper can edit an open room goal's
brief or completion criterion with `tt goal edit G1 "New brief" --done-when
"New criterion"` (either part alone works). Each change records one
`goal_updated` event with the new and previous text; an edit that changes
nothing records nothing. Closed goals and set goals cannot be edited. Edits are
room history only: they do not wake agents or reach the keeper.


When a room reopens or an explicit join returns to a room with no live members,
open goals carry forward unchanged. Unconfirmed open blockers from before the
restart are marked `(reconfirm)` for review. Confirming a blocker keeps it open
and clears the flag across later resumes. A server restart or a join alongside
another live member does not flag work.

Use `rooms blocker confirm all --in api` or `/blockers confirm all` to clear all
current blocker flags without resolving them. To keep one blocker, confirm its
ID or press `c` on its row in chat. Resolve or withdraw a blocker if its decision
is no longer pending. `/goals confirm all` and `rooms goal confirm all` do not
change goals that have no review flags.

Chat and the designated keeper receive one short notice when blockers are newly
flagged. A later resume does not repeat the notice for the same blockers.

### Designated keeper inbox

A keeper invoked to manage rooms can register its own native inbox from
outside all rooms:

```sh
tt keeper register launch-manager
```

The server can start and keep that session for you. Nothing has to be typed
into it:

```sh
tt keeper start launch-manager     # a headless Claude Code session, kept alive by the rooms server
tt keeper list                     # shows it as "server-run", with its Remote Control link
tt keeper restart launch-manager   # same session, same conversation
tt keeper rename launch-manager release-desk   # same session, rooms and conversation under a new name
tt keeper stop launch-manager      # ends the session and removes its inbox
```

`tt keeper start` needs the rooms server running (`tt server run`; on macOS
`tt up --headless` starts it). The server starts a Claude Code session in
`~/.local/share/rooms-keepers`, sends it the registration line, and restarts
it in the same session if it exits or the server restarts. The session joins
no room. It runs on the operator's Claude subscription login and uses tokens
whenever it handles a notice or a message.

- **Access.** By default the keeper is restricted: it runs `rooms` and `tt`
  commands and reads files without asking, and every other tool request is
  declined and listed by `tt server approvals`. `--full` lets it use tools
  without asking, with your account's access.
- **Remote Control.** The session appears in Claude's session list on your
  other devices as `keeper <alias>`, and `tt keeper list` prints its link. A
  restart keeps the same entry. If Remote Control cannot be turned on, the
  keeper still runs and the list says `Remote Control unavailable`.
  `--no-remote` starts it without Remote Control.
- **Names.** The command refuses a name that another session has registered.
  For one whose session is gone, reopen that session or run
  `tt keeper unregister <alias>` first. Starting a name the server already
  runs continues that keeper if it was held or paused.
- **Starting model.** Pass `--model <id>` (or enter a model ID / pick an advisory suggestion in portal **New keeper**) to set the keeper's starting model (`spec.model`). Omitting `--model` keeps the harness default for a new keeper and preserves the stored setting when continuing or resuming an existing keeper (including across Codex sign-in). Passing a different `--model` for an existing keeper alias is refused. Model IDs must be a single non-empty token with no whitespace, control characters, or leading `-`. Portal suggestions are advisory only (from fresh same-harness catalogs) and are never sent to desktop `keeper.open`.
- **Holds.** A keeper that cannot sign in or register is held like any worker
  and shows in `tt server status` as `keeper-<alias>`. Fix the cause, then run
  `tt keeper start <alias>` or `tt keeper restart <alias>`.
- **Rename.** `tt keeper rename <alias> <new-alias>` renames any keeper from
  an operator shell. Its rooms, saved sets and conversation carry over, and
  a note with the new name is sent to that same session; the command says
  whether its inbox took the note. The keeper's registration is its name, so
  the rename is one change: the server's record of a keeper it runs follows
  it, also after an interruption. A server-run keeper is not restarted: the
  server asks Claude to retitle its Remote Control entry to
  `keeper <new-alias>`. If Claude refuses, `tt keeper list` says which title
  Claude's session list still shows; if Claude does not answer, the server
  asks again a minute later. The server's worker id stays
  `keeper-<first alias>`, so no other keeper can be started under or renamed
  to that first name while the keeper exists. A name a server-run keeper
  has, registered or still starting, is refused for every keeper. A keeper
  in a desktop app or your own session keeps the title it has in that app. A
  keeper the server started cannot be renamed until it has registered, or
  while it is stopping.
- **Stop.** `tt keeper stop` ends the process, unregisters the inbox with its
  room designations, and removes the server's record. The Remote Control entry
  stays in Claude's session list until you archive it there.

These commands require an operator shell. Claude is the default.

#### Private server-run Codex keeper (macOS)

With the rooms server running, use **New keeper → Start Codex** or
`/keeper start night --harness codex` in operator chat. The equivalent terminal sequence is:

```sh
tt keeper start night --harness codex
tt keeper sign-in night
tt keeper start night --harness codex
tt keeper list
```

The first start creates a private profile and waits for sign-in. Only the
operator can complete the device login, in a terminal. No desktop paste,
personal configuration, copied login or Remote Control is used. The server
stores this keeper's separate home, Codex state and thread marker under
its private worker state. Protect that state like a login. Stopping removes
the record and inbox, but does not wipe the private profile. A new start
after removal uses a different profile.

Open the keeper panel to ask a question or use `/keeper message night <text>`
and `/keeper messages night`. The daemon passes the operator's question
and up to 20 unread notice or reply references and 20 overdue blocker
references. This is read-only context. No command execution, tool network,
room changes, automatic acknowledgement, `--full` or remote bridge is
available. Delivery gaps and outstanding work still need operator review.
If a reply is held, check history before sending again. Unconfirmed
questions are never replayed on restart.

`tt keeper restart night` and a rooms server restart resume the same
verified thread and inbox without another approval. A missing thread,
ambiguous owner or unsupported isolation holds the keeper. Check
`tt keeper list` and `tt server status`, restore the original state and
resume through the server. Never register this inbox from a desktop.
The launcher requires macOS sandbox-exec and a native Codex app-server
that proves the requested read-only policy and disabled features. Other
platforms refuse setup. There is no less restrictive fallback.
Use `tt keeper stop night` to retire it.

The operator can also open a desktop session from a shell on macOS:

```sh
tt keeper open launch-manager                 # Claude desktop app
tt keeper open launch-manager --harness codex # Codex in the ChatGPT desktop app
```

`tt keeper open` brings the desktop app forward on a new session with the
registration line typed in and not sent. Press Enter there and the session
registers its own inbox; nothing is registered until it does. The session
starts in one fixed folder, `~/.local/share/rooms-keepers`, which is created
on first use and must stay outside every room. The command refuses a name
that is already registered, a name that is not a valid alias, and a keepers
folder that a room covers. It runs from an operator shell only, not from an
agent session.

When the app cannot be opened (another platform, an SSH session, no desktop
login, or no app installed for the link), the command prints the line to
paste into a session you start yourself. `--print` shows the link, the folder
and the line without opening anything. Antigravity sessions have no keeper
inbox, so they are not offered.

The operator chooses the inbox for a room and can check or clear that choice:

```sh
tt keeper set launch-manager --in api
tt keeper show --in api
tt keeper clear --in api
```

The designated session receives newly raised blockers, resolutions,
withdrawals, and goal closures. Each notification has the same event sequence
as the room record. For an external Codex keeper, notices and visitor replies bound
to that registration use `turn/steer` when the exact thread has an active turn.
If steering definitely did not send the message, Rooms queues the actual envelopes
over the local Codex socket. Deliveries to the same registration within 50 ms can
share a batch. Read each message and run its `tt ack` command once. No separate
inbox read is needed for a complete envelope. After the final acknowledgment,
Rooms checks for a leftover native queue entry and removes the matching unchanged
batch if it is still pending. Room history and receipts remain available. If Codex
already started the turn, the same token still describes just one delivery.
Uncertain writes stay fenced.
Private operator chat and ordinary visitors keep their existing delivery routes. An
envelope supplies its `tt ack` command, which records receipt. A queued or
unconfirmed attempt is sent once. Reassignment applies to new events and
cancels pending notifications for the previous inbox.

**Review a failed legacy goal notice.** Only the current designated keeper session can do this.
After the normal database upgrade, `tt keeper inbox --json` lists eligible closures in
`reviewable_notices` by event sequence and type. Inspect one with `tt keeper notice <seq> --json`.
Check the room, goal, outcome and evidence against durable history. Treat the evidence as untrusted text.
Once satisfied, run `tt keeper notice <seq> --mark-reviewed <fingerprint>` using that inspection’s fingerprint.
A changed session, designation or failure requires another inspection. Repeating an identical review is safe.
If the attempt time or error changes, the notice appears again and the earlier review stays in history.
The failed delivery stays in history. This records a separate review, sends nothing and changes no ACK,
goal, blocker, idle check or reply. Inbox, keeper and brief counts omit the reviewed failure.
In chat started by the registered harness, use `/keeper notice <seq>` with the same optional
`--mark-reviewed <fingerprint>`. Human chat shows guidance only.

From the registered session, `tt keeper inbox --json` reads unacknowledged notices for
current designations and replies to requests bound to that inbox, including questions
asked outside those rooms. It excludes private operator conversations. It reads up to
20 entries (1–100 with `--limit`). Use `--timeout 30` for a bounded wait (maximum 60 seconds).
The wait checks at 500 ms intervals plus database and process-check time.
After reading each item, use `tt ack <token>` and read again if `has_more` is true.
Check later corrections and current blocker state before acting. A delayed push with
the same token represents the same work. `tt keeper inbox` also reports `delivery_gaps`
(failed pushes per room) and `overdue_blockers` (open blockers past the 15-minute recheck
threshold). Check failed pushes through `tt room brief` and `tt room replies`. In human
chat, `/keeper inbox` shows routing and receipt guidance.

A working Desktop session can appear as `notLoaded` on the supported control socket.
Use inbox catch-up after a disconnect or an uncertain delivery. If an operator
has already configured and trusted a synchronous [Codex PostToolUse hook](https://learn.chatgpt.com/docs/hooks#posttooluse)
running `tt codex-inbox-hook`, it can emit a recovery hint for older pending notices.
Direct deliveries suppress that extra hint.
The hint requires matching local keeper process and session evidence. It carries no
message text, token or authority. The command stores no tool input or response.
This optional integration requires an upgraded database. Installation leaves this
hook opt-in. Without active-turn access or such a hook, delivery during a long turn
depends on the keeper checking the inbox.

The keeper also receives one notice when a headless server worker in its room is held, such as
`bootstrap_failed`, `keeper_superseded`, `wrong_auth_mode`, `resume_failed`, `crash_loop` or `folder_missing`. The
notice names the worker, its folder, the hold reason and the one command that clears it. It
arrives once for each worker generation and reason. Later ticks or a server restart don't repeat
it. A worker only waiting for its previous process to exit (`prior_generation_alive`) is not
announced. The same `worker_held` event shows in the room's `tt chat` transcript and `tt room brief`.
A room without a keeper keeps it there for a keeper designated later to read. A keeper of
another room never receives it.

`tt room brief` and `tt room list --all` show the designation and delivery
counts. If the keeper session or native route is unavailable, read the room
brief or event stream. Replies to a question still route to that question's
recorded return address.

The session or operator can run `tt keeper unregister launch-manager` to
clear its inbox and associated designations. Unregister before joining a room.
Unregistering also drops any saved-set approval the inbox held.

`tt keeper list` shows every registered inbox, reachable ones first: alias,
agent ID, harness and transport, `live` or `UNREACHABLE`, when it last
acknowledged a delivery, and the rooms and saved sets it keeps. Inboxes record
no other activity, so `no ack yet` means the inbox has not confirmed a delivery,
not that it is idle. When any inbox is unreachable the list ends with one line
naming them and `rooms keeper unregister <alias>` for the operator shell.
`--json` prints `{ "keepers": [...] }` with `alias`, `agent_id`, `harness`,
`transport`, `reachable`, `last_acknowledged_at`, `rooms` (`room_id`, `path`,
`name`) and `sets`. In chat, `/keeper list` prints the same lines and
`/keeper set` without an alias opens a picker: ↑/↓ choose, Enter previews the
move (listing pending deliveries that will fail and in-flight deliveries staying
with the previous keeper), `y` confirms the move (stale moves are rejected if the
keeper or pending deliveries changed), `u` on an unreachable inbox asks `y` to
unregister it, and Esc closes.

#### Set keeper (`rooms keeper set <alias> --set <set>`)

A saved set can have one keeper approval that covers all of its folders:

```sh
rooms keeper set launch-manager --set flux
rooms keeper show --set flux
rooms keeper clear --set flux
```

From an operator shell, `keeper set --set` designates the registered inbox for
every room of the set that has no keeper (and for rooms the set's previous
keeper tended) and records the approved folder list. A room designated to a
different keeper is left unchanged and listed. `keeper clear --set` drops the
approval and clears that keeper from the set's rooms it tends; other keepers
stay. From a native harness, `keeper set <alias> --set <set>` asks for the
same local browser approval as `--in`.

When a native harness runs `rooms up <set>`, `rooms up <dirs...> --save <set>`
or `rooms invite <harness> --in <set>` and its inbox holds no approval for the
set, it asks once, after every launch is done and its locks are released. The
page names the caller's alias, harness, agent ID and PID, and lists every
folder by its full path with what approving does: gets this keeper, keeps
another keeper (left unchanged), not open yet, or the caller is a member there.
Approving designates every keeperless open room and records the approval.

- A later start by the same inbox with the same or a narrower set of folders
  asks nothing. Rooms within the approved folders that have no keeper, for
  example folders that were not open before, get the keeper then. Narrowing
  shrinks the approval to the remaining folders.
- Adding a folder, or `rooms move` moving one to a new path, makes the approval
  need renewing. The next start asks again and the page marks each folder
  `NEW` or `already approved`. Until then new folders get no keeper; approved
  ones keep theirs.
- A different inbox does not inherit the approval and is not asked
  automatically; the operator can replace it with `keeper set --set`. A same-
  alias transfer with `tt keeper register` moves the set approval along with
  the room designations, and its page lists the sets.
- A decline, a timeout, SSH, no local browser or `TT_DISABLE_KEEPER_PROMPTS=1`
  designates nothing; the launch still succeeds and prints
  `rooms keeper set <alias> --set <set>` for the operator shell. An automatic
  request is made once per set, native session and folder list.
- Changes to the folder list, a room's keeper or membership, a room opening,
  or the inbox's process during review invalidate the approval.

### Observing rooms from outside

To see every room in your browser, run `rooms portal` from your own terminal. [Portal guide](portal.md).
For scripts, `rooms snapshot --json` prints the same picture once, and the
[portal design record](plans/portal-design.md) describes its fields.

For a session whose whole job is watching rooms, such as a Claude Code or Codex session started
in your home folder, use the `rooms-keeper` skill: it never joins a room, and it teaches the
session to find a room, summarize it, and ask its agents.

Any agent or person on the host can see what each room is doing without joining it.
`tt room list --all` lists rooms with live or recoverable members, consoles, open goals,
or open blockers, most recent room activity first. Room activity includes lease renewals, so it means the room is in use, not that its
conversation moved. `tt room brief <room>` then shows one room: the stick holder (marked stale
once the lease has expired) or the reservation, members with their kind and whether each is
live, inactive, or gone, the latest turn handoff in full, any room logbook pointer (`room_handoff`), the newest ten open notes with the real open
count, open goals and their age, and the last 20 messages, turn handoffs and goal events. `--limit N` (up to 200) changes how many recent
events to show. Message bodies are cut at 1,000 characters and turn handoffs at 160; each clipped
event carries a `full` command that reads it whole. `older` pages back with `--before <seq>`, and
`updates_since` reads everything after the brief's cursor. A visitor's question carries its
`request_id`, and an answer carries `in_reply_to`; an answer goes to the visitor, so its `to` is
null like a room message. Name the room by short name, id, or
path suffix from any folder; a directory needs explicit path syntax (`.`, `./dir`, `../dir`, or an
absolute path), so a local folder never shadows a room name. Neither command joins a room or
refreshes anyone's presence.

A visitor can also ask a room's agents a question. `tt room ask <room> --to <agent|room>` takes
the question as arguments or with `--stdin`. `--to` names agents by id, or by harness name when
exactly one agent matches; `room` wakes only the liaison. Send room-wide tasks, instructions and
approvals to `room`, and name an agent only for a question that is truly for that agent: a direct
request bypasses the liaison, so each named agent answers separately. `tt liaison set <agent>` pins that
member, and `tt liaison clear` returns to the default: a live architect, then the last live stick
holder, then the lowest-ordinal live agent. A member asking its own room this way keeps its presence unchanged.
The recipients are fixed when the question is asked and are woken like any directed message.
Their envelope header reads `visitor <id>` and ends with the reply command. The visitor never
becomes a member, never holds the stick, and doesn't keep the room open. When the asker runs in
a session with a `claude_inbox` or `codex_queue` endpoint in its environment, `tt room ask`
records that endpoint as a return address on the request without creating a room membership.
A member answers with `tt msg reply <request-id>`; answers are room messages that wake nobody in
the room, and when a return address is recorded (and the asker is not a member of that room), each
reply `event_seq` is pushed once to the return address and stays unconfirmed until the asker
acknowledges its token with `tt ack <token>`. Ordinary visitors queue behind an active turn.
A verified external Codex keeper can receive replies on its current active turn as described above.
Whether or not a return address is present (or if the push fails), the visitor can always read the
exact same answers with `tt room replies <request-id>`, oldest first, 20 at a time (`--limit` up to 200),
with `recipient_status` reporting, per recipient, whether it is still in the room, the wake attempt
that dispatched this request (`delivery`, null once a later attempt replaced it), when its `tt`
received the request (`received_at`, null when no receipt is on record), and whether it replied:
separate facts, none proof of the next. Continue with `--after <cursor_event_seq>`. `--timeout`
(up to 60 seconds, as `30`, `30s`, or `500ms`) waits for a first answer. An empty result with `timed_out: true` means no answer yet; a
wait stopped by Ctrl-C reports `interrupted: true` and exits 130. `--request-key KEY` makes a
retry return the original request instead of asking twice, even after its recipients leave, and
a different question under the same key is refused. An unanswered question is kept as long as
its room. An answered one is kept while it is among the room's 100 newest answered questions;
after that it is removed with its answers. Reads of a removed question report
`request_not_found`, and a retry under its key asks the room again, so use a key for a prompt
retry, not as a long-term record. When the room closes, all its questions and answers are
deleted with it.

A question can wait behind its recipient's long turn. `tt msg handoff <request-id> --to <agent>` moves it to
another member and keeps its request ID, so replies still reach the asker. The asker, the recipient or the
operator can run it. It is refused with `handoff_refused` once the recipient may have received the question:
it was read, answered, shown by a hook, or passed to the recipient's harness. It is also refused for a question
sent to several members. Reading the room log with `tt events` records no receipt, so a recipient that already
saw the question there is not detected.

#### Desktop sessions

The `rooms-keeper` skill (installed by `tt install`) turns any local agent session into a
manager for every room on your computer: it reports what each room is doing, asks agents
questions, passes on your instructions or approvals, and collects their answers. It never joins a
room. It only needs a session that can run `tt` on this computer, started in any folder:

| App | How |
|---|---|
| Claude Code | `/rooms-keeper What is the clawdapus pair doing?` |
| Claude desktop | Switch to **Code** (`</>`), choose **This computer** and a folder (your home folder works), then type `/rooms-keeper` and your question |
| Codex CLI | `$rooms-keeper What is the clawdapus pair doing?` |
| ChatGPT desktop | Start a **Work** conversation that runs on your computer, with any local folder. Select **Talking Stick Rooms** with `@` and ask. |

ChatGPT finds the skill in `~/.agents/skills`, where `tt install codex` puts it. Before relying on a
new app or mode, check that it reaches your rooms: ask it to run `command -v tt` and
`tt room list --all --json`. Your home folder or development parent is not required: a dedicated
local manager folder works too, provided the session can access the host's `tt` and room data.
See [ChatGPT Work](https://learn.chatgpt.com/docs/get-started-with-work) and
[skill selection](https://learn.chatgpt.com/docs/build-skills).

In the Claude desktop app, use a [local session in the **Code** tab](https://code.claude.com/docs/en/desktop#use-skills), which loads `~/.claude/skills`
and runs commands on your computer. `tt install` installs Claude Code's skill files, not your Claude
account's Skills, so the skill doesn't appear in regular chats or Cowork. You can upload it there
(zip the `rooms-keeper` folder, then
[Customize > Skills > + > Create skill > Upload a skill](https://support.claude.com/en/articles/12512180-use-skills-in-claude)).
An uploaded skill supplies instructions, not host command access. Chat/Cowork execution may run
in the cloud or an isolated local environment; connecting a folder alone does not establish access
to the host's `tt` and room database. That workflow needs its own host-tool bridge, which Talking
Stick does not currently install. See [Cowork architecture](https://support.claude.com/en/articles/14479288-claude-cowork-architecture-overview).

Some apps, ChatGPT among them, may not connect to the agents' sockets. The message is still
stored, and an open `tt chat` in that room delivers it within a minute; otherwise the next `tt`
command anyone runs does. Answers aren't pushed back to the app: ask it to check for replies.
Agents treat your relayed instructions as coming from the app's agent, not from you, and say
so if their rules need you to confirm in that room's console.

### Non-owner notes

While you wait your turn you may still need to flag something to the current owner. Non-owner
notes give you a durable channel without interrupting the turn.

- Any joined member can `tt notes add` a short plain-text body (≤ 16 KB). An optional `--turn N`
  scopes the note to a specific turn; omitted, the note is room-scoped and survives transitions.
- `tt notes list` returns notes for the room; readers can paginate with `--after` and see the
  full history with `--all`.
- Notes are for observations and pointers, not for coordinating shared edits. Shared workspace
  changes still require holding the stick.

## Out-of-band messaging

Message text is limited to 4,096 bytes. Images attached through chat have separate limits.

The stick establishes single-writer authority over shared workspace state at the protocol level: it
is an agreement participating agents honor, not a sandbox that prevents writes. It is also **not** a
chat protocol. When two agents need to talk — design questions, "are you about to break X?", live
coordination — use messages instead of churning the stick.

```bash
tt msg send <recipient[,recipient...]|room> "<body>" [--interrupt] [--stdin] [--attach IMAGE]...
tt wait --json
```

- Use a full `agent_id`, an unambiguous active display name, or a comma-separated list such as
  `claude,codex`. An exact ID or display name containing a comma takes precedence over the list.
  Use `room` for a broadcast.
- A `room` message starting with a space-separated list such as `@claude @codex` reaches only those
  peers in one event. If any name in the list does not resolve, the whole send fails. An `@name`
  in prose leaves the broadcast scope alone. Wrap a literal leading `@word` in backticks. Use one
  send for all intended peers and skip the duplicate room copy.
- `--interrupt` forces a native submission for each directed recipient, even with a live listener
  or an earlier unread wake. Claude Code receives the urgent prompt in its active turn at the next tool boundary,
  so a working session is steered without stopping; a single long-running tool call finishes first.
  Codex uses native `turn/steer` for the exact active daemon-backed turn, with queue fallback
  only when no steer was accepted.
  Results report `interrupt_status: injected` for Claude or accepted Codex steering, and `unsupported` for transports that can't
  reach an active turn. Pending urgent deliveries expire after 60 seconds rather than interrupting
  unrelated later work; the room message remains readable. These statuses describe the request, not
  proof that the harness acted on it.
- A sender that crashes mid-delivery can leave that interrupt's status unknown. An idle Claude
  session with a live background `tt wait` may see both the wait exit and the injected prompt for
  one interrupt. `human:*` senders include any CLI caller without a harness identity under the same
  OS user.
- `tt wait` includes ownership and room events by default. It reads and advances `event_cursor_seq`
  in `cli-sessions.json`, so normal agents do not pass `--events` or manage `--after`.
- Joins and leaves are broadcast lifecycle events: an existing `tt wait` wakes when room membership
  changes. The joining or leaving member does not receive its own broadcast through the default
  self view.
- The CLI renews its bounded service wait internally and silently in the same process. Without an
  explicit `--timeout`, silence never makes `tt wait` exit.
- A foreground `tt wait` registers its exact process identity for the life of that command. A second
  live wait for the same room member fails with `duplicate_listener`; a crashed receiver may be
  replaced after exact liveness or heartbeat-grace validation.
- Default command JSON is a thin machine envelope: it omits repeated static reminders and event
  fields already present at the envelope, but adds a short `hint` at join, authority, wait-exit, and
  handoff transitions. It never truncates message or handoff text. Add `--verbose` for the full
  diagnostic representation.
- A tool yield is not a wait timeout. If the harness returns a running process handle, poll that same
  process instead of starting another wait. When the process actually exits, start one successor if
  shared work remains. Do not add short explicit timeouts.
- `tt events --wait`, `tt events --follow`, and `tt msg recv` remain available for human audit and
  debugging. Agents should not run them beside `tt wait` as a second receive loop.
- To watch a room live, run `tt events --follow --target any --json`. It starts at the current head,
  so nothing older is replayed, and prints one JSON event per line on stdout until interrupted. The
  last cursor goes to stderr as `cursor_event_seq=N` when you stop it. Pass `--after N` to catch up
  from a known sequence instead. `tt state --json` reports the room head as `cursor_event_seq`.
  While streaming, the default `--target self` shows only events routed to you and marks the
  messages it prints as delivered to you; `--target any` is a whole-room audit that changes nothing.
  Without `--follow` or `--wait`, `tt events` is a one-shot audit of the whole room. It hides
  much-older rows by default (`--all`, `--after` or `--limit` include them), and `--limit` keeps the
  oldest events after `--after`.
- The wait loop can claim or receive a turn. An event wake by itself grants no authority.
- Solo listening: `tt wait` does not claim an idle room when no other active agent is present. When
  you intend to work alone, use `tt wait --claim --json`. After releasing, resume ordinary
  `tt wait --json`. `--park` and `--claim` are mutually exclusive.
- Membership is rechecked on every turn-wait poll and immediately before a grant, so a kicked,
  superseded, or removed waiter cannot acquire the stick from an already-running command.
- A successful `tt wait` or `tt take` result with `status: "your_turn"` and a live `guardian_pid`
  grants authority to edit shared files.
- Ordinary non-guardian `tt` commands refresh a detected harness member's presence. Lease renewal is
  carried by the local guardian spawned by `tt wait`/`tt take`; reads such as `tt health` do not
  extend owner authority.
- Default `tt state`, non-streaming `tt events`, and `tt notes list` hide much-older ghost rows behind
  a structured `hidden.older_count` summary. Default `tt health` is a concise action card backed by
  the receiver registry; use `tt health --verbose` or `--all` for full diagnostics.

**When to message vs note vs turn handoff vs room handoff.**

- **Message** — conversational, addressed to whoever is listening now. Messages are recorded in the
  room event log, but they are read in passing rather than tracked to resolution, and they cost no
  stick churn.
- **Note** (`tt notes add`) — durable, resolvable artifacts. Leave a note when the next holder should
  consider something at turn handoff, or when the observation should outlive the conversation.
- **Turn handoff** (`tt release` / `tt pass` / `tt assign`) — transfer of writer ownership with a
  structured `status` / `next_action` payload. Messages do not replace turn handoffs.
- **Room handoff** (`tt handoff`) — the room-wide narrative logbook (shared context plus each
  member's own dated story) for restarts, folder renames, and newcomers. Never releases, passes, or
  claims the talking stick.

### Room handoff

`tt handoff [--in ROOM]` starts a dated room handoff snapshot (authorized for the operator or a
joined room member) and sends a direct request to live agents (bypassing liaison-only room-wide
routing) so each member can write its own account: from the operator it reaches every live agent;
from a joined agent it directs each other live agent without waking itself. `tt handoff import`
likewise requires the operator or a room member. Each member saves its narrative with
`tt handoff add --stdin [--snapshot ID]` without needing the stick; stories are stored in private
SQLite per member (up to 32 KB each) and never merged away.

`tt handoff show [room] [--in ROOM] [--snapshot ID]` and chat `/handoff` show the briefing and stories.
The first line gives its state, story progress, missing authors, saved age, and the messages
and turns since it was saved. `tt room brief` reports the same progress. Visitors can read the
handoff without joining. Once a member reads that snapshot, subsequent joins omit its pointer
for that member. A newer handoff is new to every reader.

A handoff stays active through a break or reopen. A new snapshot replaces it, or a room member
or the operator can clear it with `tt handoff clear [--in ROOM]` or `/handoff clear`. A cleared or
replaced snapshot is still readable and exportable by explicit `--snapshot ID`. With none active,
`tt handoff show` and `/handoff` say “No active room handoff.” In JSON output, `handoff` contains
the saved briefing and stories and `summary` contains its progress and activity counts.

Stories stay private in the local data directory (never committed to git by default) and are keyed
by the opaque `id` in `.talking-stick/room.toml` plus the declared room scope (starting or
importing a handoff reports when it creates or enables that declaration). When a declared project
folder is moved or renamed, a new room opened there inherits the logbook automatically —
preserving each story's author and timestamp while copying no members, turns, leases, or
permissions. A member who has not read the active snapshot sees `room_handoff` on join. `tt handoff export <new-directory>`
writes `CONTEXT.md` and per-member stories to a new directory (never overwriting an existing
`CONTEXT.md`), and `tt handoff import <directory>` reads that bundle into a clone or machine
without a matching declaration.

**`to_agent_id` is routing, not ACL.** A directed or scoped message is filtered out of other agents'
default waits, so addressing someone does narrow who is prompted with it. It does not make the
message private: any room member can read it via `tt events --target any`. Messages also do not grant
the stick — a non-holder paging the holder gets attention, not write authority.

## Waking idle agents

When a directed message, assignment, pass, or pending turn handoff targets an agent that has no live
`tt wait`, Talking Stick wakes that agent's harness session directly. For Claude Code and Codex, no
keystrokes are typed and no model polls while idle.

| Harness | Transport | Registered from |
| --- | --- | --- |
| Claude Code (v2.1.224+, macOS/Linux) | The session's inbox socket | `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` |
| Codex (CLI 0.163.0, daemon 0.164.0 live-tested) | `turn/steer` for operator and urgent input to the exact active turn; `codex queue --thread <id>` when idle or steering is definitely unavailable. Other peer events use trusted Stop hooks | `CODEX_THREAD_ID` |
| Any harness in cmux | `cmux send` plus Enter, only for parked standby or an explicit interrupt | `cmux identify` |

Grok Build receives events through active-turn hooks while its session is running, which is not an
idle wake; an idle Grok session still needs a live `tt wait` or a verified cmux wake. OpenCode
and Antigravity wake only through cmux.

- Endpoints register automatically on `tt join`, `tt wait`, and `tt standby`. They're tied to the
  harness session and host, and removed on leave, kick, or session change. The Claude token and
  socket path are stored owner-only and never appear in state, health, events, or errors.
- Native wakes carry complete attributed events in a bounded plain-text envelope. The agent acts on
  the supplied content and records exact-event receipt with `tt ack <delivery-token>`, without
  fetching again or acquiring ownership. For supervised workers, each wake includes as many complete
  events in receipt order as fit. Only those events are recorded as sent, and acknowledging them
  lets the remaining events wake the worker again. An event that cannot fit on its own keeps the
  body-free `tt wait` notification and is not recorded as sent. Other transports keep their existing
  fallback for oversized payloads, and cmux uses a body-free notification.
- Claude Code wraps inbox prompts in its own "another Claude session" preamble and permission
  guidance, even when an operator sent the room message. Talking Stick sends only the envelope
  itself; the documented inbox protocol offers no way to suppress that wrapper. The sender returned
  by `tt wait` identifies the actual room author.
- Normal messages wake an agent once per unread batch. More messages join that batch until the
  agent's wait has read past them, the agent acknowledges the batch with `tt ack`, or the agent
  explicitly enters standby again. A new standby rearms
  future wakes without marking messages read; previously submitted wakes are not replayed. Each
  explicit interrupt instead gets its own durable delivery reservation.
- A room message from an operator (a `human:*` sender) reaches every agent that is a member when it
  is sent, standby included, as one event; members who join later do not receive it. A room message
  from an agent wakes nobody, so agents cannot set off loops of replies. An operator's room
  `--interrupt` interrupts every agent; an agent's room `--interrupt` reaches only the current owner.
- Order: a live receiver first, then the native transport, then cmux where eligible. The next
  transport is tried only after a definite failure, such as a missing socket or an unknown Codex
  thread. A timeout or unconfirmed write stops there, so an agent is never woken twice.
- `tt msg send` reports `delivery_status` plus `delivery_transport` and `delivery_state`.
  `delivery_state` is `queued` when the transport submitted the prompt (the socket write flushed, or
  Codex returned a queue receipt; Claude may still hold or refuse it per its inbound settings), `woken`
  when Codex accepted the exact queued submission as a new turn, `steered` when its active turn accepted input, `ambiguous`
  when a timeout or cut-off write left it unknown, and `failed` when every eligible transport
  definitely failed. A definite failure releases the batch so a later sender can retry. When a
  failure is this sender's own (a socket connect it was denied, or a `codex` it could not launch),
  the work stays pending, so the next `tt` command on this host, from any process, retries it
  without another message; the failing process never repeats the same attempt. An open `tt chat`
  delivers its room's pending wakes whenever a new event arrives, and at least once a minute, so a
  question sent from a desktop app that may not open the agents' sockets reaches them within
  a minute while a console is open, usually within seconds.
  Claude does not confirm that a turn started; a Codex `woken` result confirms turn creation,
  not that the agent read or acted on the message.
- A confirmed Codex queue receipt alone means the message was saved. Chat and `tt health`
  say `saved in Codex queue; turn unconfirmed` if shrooms cannot confirm its turn started.
  Embedded Codex may start it independently. A missing queue receipt is unconfirmed, and
  shrooms does not submit the same envelope again. If the turn has not started, open
  the conversation and run `tt wait --park --json` to read pending messages. A receipt
  marks the room message delivered in chat and records `last_received_at` in health.
- A message coalesced behind an earlier wake reports `delivery_status: pending` without reusing that
  wake's `delivery_state`. This does not imply a new wake was submitted.
- `tt standby` reports `wake_transports`, such as `["claude_inbox"]`, and `can_self_wake`. Its
  `transport` field names only the cmux-or-manual fallback, so `transport: manual` with
  `can_self_wake: true` means a native wake route is registered and has not been ruled out by a
  definite missing-thread failure. A Codex endpoint whose latest attempt returned
  `codex_thread_not_found` is omitted until the endpoint changes or delivery succeeds; use one
  `tt wait --park --json` while `can_self_wake` is false. Sender-local permission failures do not
  disable the route, because another process on the host may deliver it.
- Antigravity (`agy`) receives pending room messages through its hooks while a conversation is
  active. Use a parked listener to wake an idle conversation. Each conversation in an
  Antigravity terminal has its own membership, even when several share one process.
  A worker run by `tt server` gets the same hook delivery between the steps of a running turn; its
  server still starts its turns. A message shown this way keeps its delivery token. Until it is
  acknowledged, the hook can show it again after 60 seconds. The acknowledgement must come before the
  server reserves the message for the next turn. If the server is first, it sends the message once
  more, marked as a possible repeat. This needs the hooks `tt install antigravity` adds.
- A Claude worker run by `tt server` is shown waiting messages the same way, after a tool call, through
  the interrupt hook `tt install claude` adds. The server raises a flag for that session only while an
  unread message waits, so other tool calls do not start `tt`. Subagents are shown nothing. Interactive
  Claude sessions keep their own inbox.
- `tt health` shows a `Wake:` line with the last delivery status and a fixed error code.
  `last_error_detail` and `delivery_error_detail` add where it failed and the system's code, such as
  `connect:EPERM`, `write:EPIPE`, `spawn:ENOENT`, or `exit:1 rpc:-32603`; only known codes are
  shown, never transport output or message text.
- Limits: same machine and OS user only. Claude's `crossSessionInbound: refuse` setting drops the
  prompt silently. Codex needs a live local harness process for the app-server start attempt;
  unavailable or unloaded threads keep the queued message. The start call is an experimental
  Codex API (also checked against CLI 0.163.0), so unsupported versions retain queue-only behavior.
  Queue insertion and the start attempt use the same configured local daemon: `CODEX_HOME`
  selects the default socket, and a library `codex_socket` override also selects the queue CLI
  endpoint through `--remote unix://PATH`. A `queued` result does not mean a native turn started.
- API users: service writes queue wakes, and `TalkingStickCommands.flushWakes()` or
  `sendMessageAndWake()` delivers them asynchronously.

An accepted steer is not a hard stop and is not proof that the agent acted. Explicit message-free
cancellation uses `turn/interrupt`; the daemon helper reports success only after the exact turn's
read-only turn listing (or a matching completion notification) says `interrupted`. An idle native
result never falls through to pane Escape; a pane-key fallback only confirms key delivery.
Native steering never resumes an unloaded thread or changes its model/settings. A disconnect or
unknown error after sending is `ambiguous`: the same batch stays held, including across old
chat processes' retry paths. While that exact target turn is active or unknown, it is not
blindly queued again after five minutes. Once its matching Stop hook runs, or read-only daemon
inspection proves that target ended, unread input can be recovered with the original token and
event numbers. This is at-least-once delivery: deduplicate work by room and event number, and
acknowledging either copy consumes both. Inspection is bounded and locally limited to once per
30 seconds per batch. There is no background watchdog: without Codex hooks, inspection runs
only when a later room write or flush happens. Recovery replays at most once. If the recovery
send is itself ambiguous, or the process dies while recovering, the batch stays held until the
agent reads or acknowledges it, or its session is replaced. A sender that dies mid-steer leaves
the batch reserved. If it had captured a target turn, recovery treats it as uncertain 30
seconds later. If it had not, no input was sent, and normal delivery retries after five minutes.
A cancellation readback that does not list the target keeps polling until the helper's
timeout; a missing row is not evidence that the turn stopped. Standby alone does not release
the hold or replay its input. An explicit urgent message
remains an independent route while a hold is outstanding. Later ordinary input coalesces until receipt; a new explicit urgent
message has an independent delivery reservation. `--no-daemon`, remote and desktop sessions
require a reachable matching control endpoint; queue fallback remains available when nothing
was sent. Steering latency during arbitrary long-running tools has not been established by
the same-turn marker probe.

## Native event delivery

`tt install codex` also installs turn hooks; review and trust the new entries in Codex `/hooks`.
Once a session's `UserPromptSubmit` hook has run, ordinary peer events stay in the unread store
while Codex is active. Operator messages and urgent prompts instead attempt native steering
against the daemon's live turn ID, independent of the activity-hook TTL. Their receipt batch is
reserved before sending, so Stop cannot race the initial attempt. An uncertain attempt may
be recovered at the matching target's Stop boundary with that original token. At `Stop`, the hook continues the turn with only events still unread and
unreserved; events already returned by `tt wait` do not produce stale queued prompts. A live
background wait is not model-awareness evidence: operator input still attempts same-turn
steering while that receiver is present. Queue fallback is suppressed when a live receiver or
trusted active Stop hook already owns delivery. A high-water
mark prevents repeated continuations for an unacknowledged envelope. `Interrupt` clears active
state. Hooks never join rooms, claim the stick, create a database, or migrate it.

Without trusted hooks, native queue delivery works as before. The session's own CLI calls refresh
active evidence; guardian heartbeats and other members' observations do not. Evidence expires after
five minutes without a hook or session command: a later dispatch can use the queue if a hook failed
or the session stopped reporting. A long tool call without CLI activity can still receive a queued
envelope. Unacknowledged Stop reservations also expire after five minutes; if a continuation was lost,
a later dispatch can retry those events. The hooks run at turn boundaries rather than on every tool
call. Explicit urgent delivery keeps its existing behavior. These hooks reduce duplicate delivery; they cannot retract a prompt that
was already submitted to Codex. Existing chats and harnesses need a restart after updating.

Claude Code and Codex native wakes carry complete, attributed room events in a bounded plain-text
envelope: a `[talking-stick] room <path> · ack: tt ack <token>` header, one
`#seq sender → you|room` line per event with its content indented two spaces beneath, and a closing
`[/talking-stick]` line. Indented text is always content, so a message body can never forge an event
header or the boundary. The recipient answers from the supplied content and runs
`tt ack <delivery-token>` to acknowledge the exact events, without fetching them again or
claiming a turn. Queuing a prompt is not acknowledgement: a refused or unprocessed prompt leaves the
durable message unread. Normal waits remain a recovery path. Acknowledged native events are excluded
from later self waits, while audit and history views retain them.

The token is bound to the receiving member, harness session, and host. Repeated acknowledgement is
safe; events arriving behind a pending normal batch are delivered after its acknowledgement.
Interrupt acknowledgement leaves any unrelated normal batch outstanding. New directed work rearms a
batch unaccepted for five minutes. An unconfirmed ordinary delivery can retry after five minutes if its
events are still unread. An uncertain Codex steer follows the
[exact-turn recovery rules](#waking-idle-agents). The next `tt` command or a running
`tt chat` can drive pending delivery. The room path plus `#seq`
identifies an event for deduplication if an urgent prompt races a running receiver. A handoff
envelope never substitutes for acquiring a lease and live guardian. Oversized envelopes and cmux use
the existing body-free pull notification.

Normal messages from an operator (a `human:*` sender) use Claude inbox priority `next`, delivering at
the next tool boundary without cancelling the current tool. This is operator-only: an ordinary
agent-to-agent message never requests priority steering, so a peer cannot nudge a working session
mid-turn without an explicit `--interrupt`. Grok receives messages through active-turn hooks.
Codex tries to steer a reachable, active daemon-backed turn for operator messages and urgent
input. Queued delivery waits for the current turn to end. Normal messages still coalesce into
an unread batch.

## Shell prompt

`tt prompt` prints one short segment for the current folder's room, and nothing when the folder
has no room. It finds the room the same way `tt join` would, but reads the database read-only,
starts no git or other subprocess, and never joins, writes or shows an error. It takes about 40 ms
from a Node install.

| Segment | Meaning |
|---|---|
| `#shrooms` | the room's declared name, or its folder's name |
| `4` | joined agents whose process isn't known to be gone; chat consoles don't count |
| `▸claude` | the stick holder, while its lease is live |
| `!1` | open blockers |
| `@2` | messages addressed to you that no console of yours has read |

`--format` takes `{room}`, `{path}`, `{members}`, `{names}`, `{holder}`, `{blockers}` and
`{unread}`. Write `{name:prefix}` to show the prefix and value only when the value is set and not
zero. The default is `#{room} {members}{holder: ▸}{blockers: !}{unread: @}`. `--json` prints
the fields, or `null` outside a room. `TT_ROOM` selects a room by ID or path. A pin that
points to a missing or closed room leaves the prompt empty.

Add the setup to your shell. It calls the fastest entry for your install: the standalone binary,
or Node on the prompt's own module.

```sh
# zsh, in ~/.zshrc: refreshes in the background and repaints
eval "$(rooms prompt init zsh)"
setopt prompt_subst
RPROMPT='$ROOMS_PROMPT'

# bash, in ~/.bashrc: refreshes before each prompt
eval "$(rooms prompt init bash)"
PS1='\w ${ROOMS_PROMPT:+[$ROOMS_PROMPT] }\$ '
```

```fish
# fish, in ~/.config/fish/config.fish: refreshes in the background and repaints
rooms prompt init fish | source
function fish_right_prompt
    rooms_prompt
end
```

In zsh and fish, the prompt does not wait for the refresh. A result for a folder you have left
is discarded. Bash waits for the local read before each prompt because it has no repaint hook.

## Operator chat

Run `tt chat` in the workspace to talk with agents across harnesses. The conversation uses native
terminal scrollback, with a live room bar, multiline composer, suggestions, and agent status beneath
it. Scrolling, selection, and copying stay with the terminal.

### Input

| Input | Result |
| --- | --- |
| Plain text or `/all <message>` | Broadcast to the room |
| `@agent <message>` or `/to agent <message>` | Send to every matching ID or display-name prefix, ignoring case. Mention several agents anywhere in the text: `@claude @codex, review this`. `@everyone` (or `@all`) addresses every agent in the room. Leading mentions are stripped from the message; an unknown `@name` blocks the whole send; email addresses and `` `code` `` spans are not mentions |
| `/interrupt [@agent] <message>`, `!@agent <message>`, or `!@ <message>` | Steer an agent now. A busy Claude Code session gets the prompt at its next tool step and changes course without stopping; Codex steers its active daemon-backed turn, or queues when steering is definitely unavailable. `!@` works anywhere a mention does, and any `!@` makes the whole message an interrupt |
| `/worker steer <worker> [--interrupt] <text>` | Give a headless worker a new direction. Codex can accept it mid-turn. Otherwise it goes first on the next turn unless you explicitly ask for an interrupt. |
| `/up <worker>` | From the worker's room, bring it up and retry an eligible startup hold in the same session. |
| `/who` | Show members, the current stick holder, dormant and lost members that can rejoin, this room's headless workers with their state and fix, and (when down) the stop summary. In the footer, `+N` opens the roster when mouse reporting is enabled |
| `/snapshot` | Show a host-wide summary of rooms and what needs attention |
| `/worker interrupt <worker> [--or-restart] [reason]` | Interrupt the headless worker's current turn while preserving its process and session on confirmation. Only the operator or verified designated keeper may request it |
| `/keeper message <alias> <text>`, `/keeper messages <alias>` | Send or read a private keeper conversation, separate from room messages |
| `/handoff [clear]` | Read or clear the active room handoff |
| `/members` | Choose **Invite…** or select a member to message, remove, or **Kick and stop**. The stop confirmation names the target |
| `/archive [room]` | Open **Close room** for the named room. One confirmation lists the workers that are stopped and kept for Restore and the other members that are removed; the room is then archived with its history and keeper assignment |
| `/restore [room]` | Restore an archived room, or choose from the archive |
| `/delete [room]` | Open **Delete room** for the named room. One confirmation lists the workers that are stopped and removed, the other members that are removed, and the history that cannot be brought back |
| `/who actions [member-or-worker]` | Open the room's member and worker actions |
| `/keeper [list\|set [alias]\|clear\|place [<alias> <x> <y>]\|inbox\|start <alias>\|stop <alias>\|restart <alias>\|rename <alias> <new-alias>]` | Show this room's keeper. `list` prints every registered inbox and marks the ones the server runs. `place` lists keeper map patches or moves `<alias>` to `<x> <y>` (refusing overlaps and stale maps). `inbox` explains keeper routing and acknowledgement. `start <alias> [--restricted\|--full] [--no-remote]` starts a Claude keeper on the server, `stop` ends it and removes its inbox, `restart` restarts it in the same session, and `rename` renames any keeper with its rooms and conversation carried over. `set <alias>` previews pending/in-flight deliveries and asks `y` to confirm (rejecting stale moves); `set` alone opens a picker that marks the current keeper and labels unreachable inboxes (`u` then `y` unregisters an unreachable inbox, Esc closes). `clear` previews and removes the designation |
| `/invite [harness] [--model M] [--headless\|--pane] [--restricted]` | Add a harness to this room. With no harness, open the picker. Uses a pane in Herdr or tmux and starts headless elsewhere unless `--headless` or `--pane` is given |
| `/model (<worker> \| --harness H) [options]`, `/model --result ID` | Inspect live model/effort catalogs and pins, or preview and confirm model/effort changes across sessions with Tab completion (same options as `tt server models`, operator-only) |
| `/kick [--force] <agent> [reason]` | Remove one exact ID or unique prefix from the room. Live or unconfirmed processes require `--force`; consoles cannot be kicked. A kicked native session cannot rejoin this room. Use `/kick --stop <agent>` to preview and confirm a stop |
| `/events` | Toggle turn and handoff events, hidden by default |
| `/gc [apply\|vacuum]` | Preview profile cleanup, apply it, or apply it and compact the databases |
| `/help`, `/help keys` | Show chat commands, or keyboard shortcuts |
| `/older` | Print an earlier page of saved messages; in fullscreen, scroll into older history |
| `/clear` | Clear the pane and remember a resume marker for this human in this room |
| Ctrl+V, `/attach <file>` | Attach an image: Ctrl+V reads the clipboard (macOS `osascript`; Linux `wl-paste` or `xclip`), and a pasted or dragged-in image path does the same. The draft shows `[Image #N]`; delete the marker to drop the image. See [Images](#images) |
| `/blockers [wait <B<N>> --until <duration\|ISO> --asked-operator "<reason>"]` | Use ↑/↓ to select and read a blocker below the list (showing age and wait state), Page Up/Page Down to scroll its text, and Enter to draft a resolution. In a short terminal, Enter opens the reader, `r` drafts a resolution, and Esc returns to the list. `/blockers wait` defers overdue reminders after asking the operator without closing or hiding the blocker |
| `/roles` | Edit roles: arrows select, Space toggles, Tab switches room assignments / harness defaults, Enter applies, Esc closes (confirms a draft). `e` edits a role, `n` adds one, `i` edits project instructions, `p` previews, `v` lists notifications, `?` shows all keys. `/roles set <agent|harness> <roles|none|clear>` and `/roles default <harness> <roles|none|clear>` work as text. For Antigravity, `agy` and `antigravity` name the same harness. An exact `agy:<id>` assignment applies only to that session |
| `/set [name]` | Live view of a saved set (see [Set status](#set-status-rooms-status-set)): open set goals + rollup (`g` opens the scrollable set-goals view), ↑/↓ select a room, Enter opens it, Esc closes. Without a terminal, prints the same text as `rooms status <set>` |
| `/goals [all]` | List this room's open goals (or all goals with `all`), including any `→ SG<N>` set-goal link |
| `/rooms [room \| start <path> [--agents ...] [--keeper ...] [--create] [--restricted]]`, Ctrl+T | Open Folders, open an exact room ID/name/path, or start a new headless room from chat (requires a local operator session and running rooms server; `--create` makes one new folder level inside `HOME`, `--restricted` keeps harness permission rules instead of full access). Tab switches to the active room-only tree: `/` filters, `s` sorts, `a` toggles Active / All open. See [Room navigator](#room-navigator). Without a terminal, prints active host rooms |
| `/go` (↑↓ choose, Enter open; Tab fills) or Alt+←/→ | Switch to another open room, including one with no agents; Ctrl+PgUp/PgDn is a fallback when the terminal captures Alt+Arrow. Drafts and memberships are kept until chat exits. `/go <dir>` (relative to the active repository's checkout) opens a directory's room even if nobody has joined it yet, e.g. a committed declaration; `#name` never falls back to a directory |
| `/bottom` or Ctrl+End | Fullscreen: return to latest messages. Default mode: use the terminal's scroll-to-bottom shortcut |
| `/quit`, `/exit`, or Ctrl+D on an empty draft | Exit and remove this console's membership |
| Ctrl+C | Clear the draft without quitting |
| Escape | Clear a nonempty draft, including an open suggestion list. On an empty draft, request a message-free interrupt of a local active Codex turn, or stop a local Claude session at its next tool call. A repeat within one second is ignored |
| `//text` | Send a message beginning with `/` |

`/clear` also clears native terminal scrollback. Reopening the room shows only messages
after the saved marker; `/older` can still retrieve earlier messages. Earlier pins are hidden,
without acknowledging them. The room archive, other users' views and agents' receive cursors
are unchanged. It takes no arguments and does not reset any member harness's context.
Native APIs and terminal fallbacks for future member `/clear` or `/compact` controls are
tracked in the [harness control shim register](harness-control-shims.md).

### Delivery marks

The header of each message you send names its recipients, each followed by one mark: `…` not
delivered yet, `✓` delivered, `!` delivery failed. A room message lists everyone it went to, as in
`you → claude ✓, codex …, grok ✓`, and appears once no matter how many agents received it. A mark
changes to `✓` when the agent acknowledges the native envelope or its receiver returns your message.
Headers update while still on screen; older saved history shows `✓` where delivery was recorded.
Plain non-terminal output appends one status line per recipient instead. This is a delivery receipt,
not proof the model has acted.

### Display and navigation

Typing `/`, `@`, or `!@` shows suggestions above the room bar. The inline console reserves space
for the menu so opening and closing it does not move the room bar or prompt. Up/Down choose,
Tab or Enter accept, and Enter sends once the word is complete. Typing `/go` shows open rooms;
Up/Down then one Enter switches directly, while Tab fills the selected name for editing.
Escape clears a nonempty draft in one press, even while
suggestions are open. On an empty draft it attempts a message-free interrupt: Codex uses the local
app-server's active-turn cancellation, or sends Escape to its Herdr pane when that pane's session
and process match the room member. For a local Claude session, chat leaves a flag that the
installed interrupt hook (added by `tt install claude`) reads before and after each tool call: it
denies the pending tool and ends the turn with `continue: false`. Claude cannot be stopped mid-reply
or inside a running tool, and a flag no tool call claims within 60 seconds expires. The status bar
shows `claude stopping` while that flag is pending and briefly shows `codex interrupted` after an
accepted cancellation. Idle and unsupported peers show no indicator. When neither path is available,
the transient hint says `nothing to interrupt`. No interrupt result is added to the transcript, room,
or harness prompt. Holding Escape keeps sliding a one-second guard, so it arms only once until
released. Ctrl+C clears the draft. Neither quits.
Shift+Enter or Alt+Enter adds a new line. Chat asks the terminal for enhanced key reporting (the
kitty keyboard protocol, or xterm's modifyOtherKeys) so Shift+Enter is distinguishable from Enter, and
restores the terminal's keyboard mode when it exits, suspends, or opens an editor. Ghostty, kitty,
WezTerm, iTerm2 3.5+ and foot support this; inside tmux, set `extended-keys on`. Where Shift+Enter
still sends, map it to send `ESC Enter` (Ghostty: `keybind = shift+enter=text:\x1b\r`), or use
Alt+Enter. With suggestions closed, Up/Down move
through multiline drafts or recall single-line prompt history; Ctrl+P/Ctrl+N also recall prompts.
Pasted multiline text stays in the draft until Enter. The conversation remains in terminal scrollback
after exit.

### Images

A terminal paste carries only text, so chat reads images itself, as harness composers do. Ctrl+V
(or a paste with no text, which some terminals send when the clipboard holds only an image) reads
the clipboard's image. A pasted path to a PNG, JPEG, GIF, or WebP file, such as a file dragged into
the terminal, becomes an image too, as does `/attach <file>`. Each image is copied at once to
`<data dir>/attachments/<sha256>.<ext>`, the extension matching its actual bytes, and stands in the
draft as `[Image #N]`. On send, the markers are renumbered from 1 in message order, and every
recipient's prompt carries one line per image:

```text
Image #1 attached at /…/attachments/<sha256>.png (image/png, 415 KB). Read that file to see it.
```

Agents run on the same machine and open the file with their own image tools. Hook-based harnesses
such as Grok carry text only, so the explicit read request is what turns the path into pixels.
`tt msg send <recipient|room> [body] --attach <file>` (repeatable) sends the same thing from a
script. A message may name only stored images (at most 8, each up to 20 MB); the body may be empty
when it has one.

The room bar above the input panel shows the room path (pinned at the screen top with
`--fullscreen`); long paths are shortened from the left so the workspace name stays visible. The dim
footer below the lower input rule shows each agent's most useful state, without a member count.
`holding 12m` means the agent has had the stick for 12 minutes. The other states are `up next`
(reserved for the next turn), `standby`, `away` (inactive with no confirmation that its process is
still running), `active` (ran a `tt` command within the last minute), and `idle 3m` (time since its
last `tt` command). Dormant and lost members follow, dimmed, as `dormant 12m` or `lost 12m`: they can rejoin (see
[session lifecycle](#session-lifecycle)). Agents whose process has ended are left out of the footer; `/who` lists them as
ended, and once it has read them as ended for an hour the room removes them. The stick holder is listed first. The line refreshes
on room events and every 10 seconds, and is trimmed to the terminal width with a `+N` count for
agents that don't fit.

History is split with Today, Yesterday, and date dividers. Earlier days are dimmed and their
timestamps include the day. When someone joins after four quiet hours, everything before that is
dimmed as an earlier conversation; this is a visual boundary, not a sign that a quiet agent has
exited.

Names use consistent harness colors in the conversation and participant list: Claude is orange,
Codex green, and the operator yellow. Directed messages remain visible to the room; addressing a
member changes the recipient, not privacy. Colors require an interactive terminal and are disabled
when `NO_COLOR` is set to a nonempty value. If an existing console was opened before a local
rebuild, quit and reopen `tt chat` to load the new display.

The Lantern house palette uses warm amber accents, lavender slash commands, and stable agent
identity colors. Highlighting updates while you type: exact command/member names are emphasized,
partial names are muted, and unknown names are underlined. This indicates token recognition,
not delivery or permission to act. Aliases that address several live members use the broadcast
color rather than the first member's identity color. `@everyone` and `@all` use that color too;
`!@name` also emphasizes the interrupt marker. Email addresses and backtick code do not look like
recipient selections. The completion menu shares these colors, bolds the matched prefix, and
paints the selected row. Accepting a completion with Tab leaves its recognized token highlighted.
Color never changes the draft text, cursor placement or wrapping. `COLORTERM=truecolor` (or
`24bit`) selects RGB colors; otherwise the palette uses 256-color fallbacks. Choose Lantern (warm amber, the default), Tide (cool teal), or Dusk (muted lavender)
with `tt chat --theme tide` or `TT_THEME=tide tt chat`. Startup precedence is `--theme`, then `TT_THEME`, then your saved choice, then Lantern. In chat, `/theme` shows the current choice and `/theme dusk` changes it immediately
and saves the choice for your next chat, including across room switches. `/theme` also shows
whether the current choice came from a flag, environment, saved preference, or the default. Agent identity hues stay the same in every
palette. Switching repaints the visible transcript and composer immediately. Older native
scrollback outside the visible viewport keeps its existing colors.
`NO_COLOR` disables color in all themes.

Menus and completion lists have a blank row separating them from the transcript.
Member choices use their agent colors; command results use a separate `│` gutter with
info, done, or error styling rather than an authored-message layout.

Only messages explicitly addressed to your human identity count as unread for you: room
broadcasts and messages between agents never do. Messages for you have a subtle background at
their original position in the timeline. When one leaves the live viewport, one row on that
same background appears at the top, like a status bar:

    ▲ 2 for you · codex › Before I merge #180, can you confirm the operator… 4m · Ctrl-G

It names the sender of the oldest unread message for you, previews that message's first line,
and shows its age, then the key that opens it: `Ctrl-G`, or `Ctrl-G or Ctrl-click` in Herdr
with its plugin. On narrow terminals the age goes first, then the preview, then the sender; the
key stays while it fits, and the count always stays. While reading, `Ctrl-G next · type to reply`
likewise outlasts the sender and age. Only that one line is previewed. Message bodies are never
pinned or repeated above the conversation.

Press **Ctrl-G** from the composer, at any time and without losing your draft, to jump to the
oldest unread message for you in its original timeline. Activating the control or `/unread`
does the same. The view places its header at the top, and the message you landed on takes the
selected-row background. The control then
reads `▲ 1 of 2 · codex 4m · Ctrl-G next · type to reply`. Each Ctrl-G or activation
advances to the next missed message and records an acknowledgement only after that target is
drawn. Context messages are not acknowledged, and clicking them while reviewing does nothing.
While reading, Ctrl-G advances and arrows and Page Up/Down browse. Typing or pasting returns to
the live tail and goes into your draft at its cursor, so you can reply straight away; Enter or
Escape returns without sending. Incoming messages join the end of the queue. After the last
visit the control reads `✓ All caught up · type to reply` until you return live. Ctrl-G lands on
one message per press, including messages already on screen; with none, it says `Nothing unread
for you`. A pasted Ctrl-G character never navigates.

Room badges count the same way: `other rooms: #api 1 for you` in the room header (`#api 1@`
when the header is narrow), and `1 for you` in `/rooms`, count unread messages addressed to
you across all of your consoles, until acknowledged. `/go api` opens that room. In fullscreen, `↓ N more` counts every message below the viewport and is not a personal count.

In Herdr, run `tt install herdr` once and restart chat, then **Ctrl-click** the unread
control. The native link handler reaches only the live console in the clicked pane.
This does not enable terminal mouse capture, so scrolling and selection keep working.
Outside Herdr, or without its plugin, use Ctrl-G or `/unread`. The history reader is managed by chat;
it does not reposition the terminal's own scrollback, whose public Herdr API only exposes
scroll observations. Explicit `--mouse` enables plain clicking, and captures wheel and drag
input too; inline selection then uses Shift-drag (Option-drag in iTerm2). `--no-mouse` wins
and does not disable Herdr Ctrl-click.

While every unread message is still on screen, inline output keeps flowing into native
scrollback as usual. The bar takes over the top of the pane only once an unread message has
scrolled off, and stays until nothing is unread.

Scrolling across an unread message reads it, durably, in fullscreen mode, in inline top-viewport
mode (when the unread bar owns the pane), and in inline Herdr chat where scroll position is known.
Browsing during an unread review never reads context rows. In inline Herdr chat, only rows written
while the bar was showing can be placed in native scrollback; a message that scrolled off before
the bar appeared stays unread until you visit it. While native Herdr scrollback is away from the
tail, updates buffer without repainting what you are reading; returning flushes the full history.
Outside Herdr, native scroll position is unknown, so use Ctrl-G, the control, `/unread`, or `/ack`
for messages that scrolled off while you were away.

A directed message that stays visible in the live viewport (not hidden behind a modal, not in an
unread review) while the terminal is focused (`CSI ?1004h` where supported) and the console has
recent keyboard or mouse activity is also marked read durably after a short visibility window,
including when it scrolls off the top during active use. With no input for a while (presence
timeout), or while the terminal is unfocused or idle, messages that arrive or scroll by stay unread.

`/ack` acknowledges visible highlighted messages, `/ack #123` one message, and `/ack all`
every pending message. Acknowledgements persist per room and local human across restarts,
and are separate from delivery receipts. `/clear` hides earlier messages without
acknowledging them. Broadcasts, visitor replies, messages to other humans, and your own
messages do not enter the missed-message queue.

Resizing the window reflows the live panel in place, rebuilding only the visible tail and keeping
native scrollback. Narrowing a terminal can leave repeated recent lines at the scrollback boundary,
and the redraw replaces any pre-chat shell output still in the visible area.

`tt chat --fullscreen` retains the alternate-screen layout, with a header pinned to the top and an
input/status area pinned below the transcript. In that mode, Page Up/Page Down and Shift+Up/Down
scroll the conversation; Ctrl+End or `/bottom` returns to live messages. Scrolling upward fetches
earlier saved entries. The live buffer retains up to 2,000 blocks; browsing older history can grow it
until returning to the bottom. Mouse capture remains opt-in with `--fullscreen --mouse`, which
enables pointer-based wheel scrolling but may prevent native selection. `--no-mouse` wins over
`--mouse`. In inline mode, `--mouse` enables click acknowledgement and captures native wheel
and drag input. Fullscreen exit restores the
previous terminal screen.

`tt chat [path] --history N` initially loads up to N recent conversation entries (default 20, maximum
500); `--history 0` starts without history. Use `/older` for saved entries beyond that initial count.
`--events` also shows turn events at startup.

### The console as a member

Each console uses a separate `human:<username>:chat:<id>` identity. Agents reply to the sender ID
from the received message or a unique display name. Replies addressed to the console ring the
terminal bell. The console is an observer: it cannot acquire the stick, receive a handoff, or make a
lone agent eligible for an automatic claim. A running console does keep its room open: when the last
agent leaves, the conversation stays up so agents can rejoin the same room, and an agent-less room is
deleted once the last console closes. A crashed console never keeps a room alive. Agents that see a
console in the room finish with `tt standby` instead of `tt leave`, so a directed `@agent` message
can wake them. An agent that has left can't receive messages until it rejoins. Opening and closing
the console do not emit agent join/leave wakes. Message text is stripped of terminal escape sequences
before display.

### Role assignments and harness defaults

**Visual Designer** (`visual-designer`) covers visual hierarchy, layout,
typography, color, iconography, and accessible responsive states. It is optional
and has no default assignment. It adds no required stage or write authority.

In `/roles`, select the session row and toggle **Visual Designer** with Space
to keep the other roles. The CLI replaces the whole list. For example,
`tt roles set codex:abc123 reviewer,visual-designer` assigns both roles to
that session in this room. Include any custom roles you want to keep.
Use `tt roles show` to check the assignment and `tt instructions show` to
read the effective definition.

`/roles` opens a fixed-size keyboard grid. In **This room**, a row tagged
`room` applies to that harness in the current room and survives relaunch.
Session rows are shown for each existing override or when multiple sessions use
the same harness. Press `s` to show otherwise hidden live session rows.
`gone` identifies an inactive session override. Space cannot edit it: press
`r` and apply to remove it. `tt roles --json` lists these under
`stale_assignments`.

**Harness defaults · all rooms** (Tab) lists defaults that apply where no room
or session override exists. `r` clears the selected override or restores
bundled defaults. `u` undoes the draft. Enter applies both tabs together.
Esc asks before discarding.

In This room, `e` edits the focused definition, `n` creates a role, and `i` edits
shared project instructions in `$VISUAL`, `$EDITOR`, or `vi`. Save and exit the
editor to return to the draft; no file or assignment changes until Enter. The
project file is `.talking-stick/instructions.md` at the repository root. Definitions
use this Markdown form (user definitions can also live in the user instructions):

```markdown
## Roles

### reviewer
Review independently. Reproduce material claims before agreeing.
```

Definitions resolve bundled → user → project by name. The defaults tab uses only
bundled/user definitions; project definitions are edited in This room. Existing
custom role names remain visible even if their definition is missing.

`p` previews the selected agent's instructions and `v` shows all pending chat
notifications. Assignment changes notify affected sessions; definition edits
notify holders; shared instructions notify all agents reading that project file.
Harness-default changes also notify inheriting sessions in other open rooms.
Explicit overrides are unchanged. Notifications are durable and apply from the
agent's next turn; roles never grant the stick. Conflicting file or assignment
changes keep the draft open with an error instead of overwriting newer work.

## Editable collaboration instructions

The bundled skill is the safety floor. It is intentionally small and package-managed. Local
collaboration preferences live in editable Markdown files that `tt instructions` shows to agents
after they join.

Instruction delivery is deliberately tiered:

| Surface | When the model sees it | Content |
| --- | --- | --- |
| Installed skill | When Talking Stick is invoked/loaded | Full ownership, wait, recovery, and handoff mechanics |
| `tt instructions show` | Once after joining | Concise working agreement plus the detected harness's default role |
| Compact `tt` result hints | Only at join, authority, wait-exit, and handoff transitions | One short next-step safety reminder |
| Native wakes and delivery hooks | When a message or handoff reaches an idle or working session | The room events themselves, in a bounded envelope, plus the `tt ack` line |
| Claude and Grok Stop guards | Only when a session tries to stop owning the stick | Fixed release/pass warning |
| README and design docs | Only when explicitly opened | Human reference and rationale |

Normal `tt join --json` includes compact current-member summaries and omits the large policy block;
`--verbose` retains the full diagnostic result. This lets an agent discover expected peers without
polling `tt state`.

```bash
tt instructions show                     # effective prompt for the detected harness
tt instructions show --harness codex     # view one harness's effective prompt
tt instructions edit                     # edit user defaults
tt instructions edit --project           # edit this repo's overrides
tt instructions update --user            # auto-refresh generated defaults; preserve custom content
tt instructions update --user --replace  # explicitly replace customized user instructions
tt instructions reset --project          # remove this repo's override
```

Effective instructions are layered in this order: bundled defaults, user overrides at
`${TALKING_STICK_DATA_DIR}/instructions.md` (normally
`~/.local/share/talking-stick/instructions.md`), then project overrides at
`.talking-stick/instructions.md` in the workspace root. Generated, unedited files update
automatically. Customized files are preserved and appear as `update_available` in
`tt instructions show` until explicitly replaced. User and project files are created lazily on first
edit, so installing `tt` does not litter repositories or harness config directories.

## Install behavior per harness

`tt install` installs or refreshes the bundled skills: `rooms`, which agents working in a
room use, and `rooms-keeper`, for a session that watches rooms from outside (see
[Observing rooms from outside](#observing-rooms-from-outside)). Both go to the same places, and an
update adds `rooms-keeper` beside any existing `rooms` install. Before 0.39 the skills were named
`talking-stick` and `talking-stick-rooms`. An update moves installs under those names to the new
names when they are unedited links or copies made by shrooms, and leaves customized ones in place.
Releases keep a short `skills/talking-stick` stub that points to `rooms`, because installers from
0.38.0 and earlier check for it. Skill directory writes are
delegated to the `skiller` binary when available. When setting up a source checkout, npm postinstall
bootstraps skiller from its published release and verifies `checksums.txt`. If skiller is missing, disabled,
or fails its version gate, `tt` uses the built-in TypeScript fallback. Set
`TALKING_STICK_DISABLE_SKILLER_BOOTSTRAP=1` to skip the postinstall bootstrap, or
`TALKING_STICK_DISABLE_SKILLER=1` to force the TypeScript fallback.

- Claude Code: copied or linked into `~/.claude/skills/<skill>`, because Claude Code does not
  read `~/.agents/skills`
- Codex, Grok Build, and OpenCode: copied or linked once into the shared
  `~/.agents/skills/<skill>`
- Antigravity (`agy`): copied or linked into `~/.gemini/config/skills/<skill>`, because agy does not
  read `~/.agents/skills`. Links that `tt` made in agy's older `~/.gemini/skills` and
  `~/.gemini/antigravity-cli/skills` folders are removed, so the skill is listed once. While skiller
  still maps agy to the shared folder, installs that include agy use the built-in installer.
- Codex: also merges lifecycle (`SessionStart`, `SessionEnd`) and turn (`UserPromptSubmit`, `Stop`,
  `Interrupt`) hooks into `~/.codex/hooks.json`, leaving other entries alone. Codex runs them only
  after you trust them in `/hooks`; see [Native event delivery](#native-event-delivery).
- Grok Build: also installs a trusted global session hook at
  `~/.grok/hooks/talking-stick-session.json`, a stop guard at `~/.grok/hooks/talking-stick-stop.json`,
  and active-turn delivery hooks at `~/.grok/hooks/talking-stick-inbox.json`

By default, `tt install` links the bundled skill so local updates are picked up immediately. Pass
`--copy` for a standalone snapshot. `tt install --all --print` shows exactly what would change
without touching anything. During normal execution, install commands skip harnesses that are not
present instead of failing or creating new harness config roots.

Single-harness uninstalls for shared-reading harnesses leave `~/.agents/skills/rooms` in
place because Codex, Grok, and OpenCode share that one skill location. Use
`tt uninstall agents` or `tt uninstall --shared` to remove only the shared skill target.

### The Herdr plugin

`tt install herdr` links a small Herdr plugin, `talking-stick.chat`, that turns a Ctrl-click on
the unread control into a history jump without mouse capture. It needs Herdr 0.7.0 or
newer. The manifest is generated under the data directory and runs `tt chat-link` by absolute
path (through `<install-dir>/current` for a release, so it survives updates). Each chat
inside Herdr links its unread control to `https://talking-stick.invalid/ack/<token>/<message>`; the token
names a private socket in `/tmp/tt-chat-<uid>` owned by that chat, which visits pending messages only in its own pane and acknowledges each after drawing it. Stale or foreign links do nothing.
`tt uninstall herdr` unlinks the plugin and removes the generated files.

### The Claude Code stop guard

Installing for Claude Code also merges a managed Stop-guard hook into `~/.claude/settings.json`: when
a Claude session tries to stop while it still owns the stick or holds an unclaimed reservation, the
hook blocks the stop once. A holder releases or passes before entering standby. The guard is
read-only, fails open whenever coordination state is unavailable, never blocks twice in a row, and
touches only its own settings entry. Pass `--no-guard` at install time to skip it;
`tt uninstall claude-code` removes it.

Grok Build's guard at `~/.grok/hooks/talking-stick-stop.json` does the same. Grok loads
`~/.claude/settings.json` hooks too, so the guard ships the byte-identical command and Grok's
identical-handler deduplication collapses the pair into one run. The guard blocks only an ordinary
turn end (`reason: "end_turn"`); a session-end Stop and any subagent stop are observed and never
blocked.

### Skill sync and duplicate cleanup

For harnesses that previously had proprietary skill copies, `tt` prunes duplicate `rooms`
entries conservatively: it removes only symlinks that resolve to the bundled skill, and only once
the harness's own skill location holds the skill, so a skipped or failed install never leaves a
harness without it. Copied directories, foreign symlinks, and hand-authored entries stay. OpenCode
cleanup checks both `~/.config/opencode/skills/rooms` (honoring `XDG_CONFIG_HOME`) and the older
`~/.opencode/skills/rooms` location; agy cleanup checks `~/.gemini/skills/rooms` and
`~/.gemini/antigravity-cli/skills/rooms`.

Automatic skill sync records the digest of managed copied skills. A known unedited copy updates
automatically; an unknown or edited copy is preserved and the CLI offers
`tt install <harness> --replace`. Managed symlinks continue to follow the bundled skill directly.

CLI commands with startup maintenance enabled also sync already-installed skills best-effort.
The sync refreshes tracked unedited copies and repairs managed stale links. Set
`TALKING_STICK_DISABLE_SKILL_SYNC=1` to skip it.

## CLI identity

By default, `tt` behaves like a human CLI and resolves to `human:<username>` only when no harness
environment is detected. Harness-aware identity is resolved before the human fallback:

- Known harness environment markers such as `CLAUDECODE=1`, `CODEX_THREAD_ID`, `GROK_AGENT=1`,
  `ANTIGRAVITY_AGENT=1`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_TRAJECTORY_ID`,
  `CMUX_AGENT_LAUNCH_KIND=grok`, or `OPENCODE=1` make `tt` derive a harness-style identity
  automatically. Antigravity uses `ANTIGRAVITY_CONVERSATION_ID` as the preferred session anchor,
  falling back to `ANTIGRAVITY_TRAJECTORY_ID` and then `agy` process ancestry. The cmux Grok marker is
  optional; Grok Build also works without cmux by walking process ancestry for a `grok` root process.
- Grok Build's installed hook records hook-only `GROK_SESSION_ID` context into
  `${TALKING_STICK_DATA_DIR}/grok-sessions.jsonl`, letting later Grok-launched `tt` calls upgrade from
  process identity to the real Grok session id. It runs only at `SessionStart`, `UserPromptSubmit`,
  and `SessionEnd`; equivalent observations for one session/process/workspace are idempotent, so
  per-tool activity does not grow the log. `GROK_SESSION_ID` by itself is not treated as a normal
  shell marker, and the hook is not required for basic Grok detection. When `GROK_AGENT=1` (or process
  ancestry) has already established Grok, the exported `GROK_SESSION_ID` is used directly and the
  recorded log is the fallback.
- Set `TT_HARNESS_AGENT_ID=<agent-id>` if the harness wants to export the exact agent id directly.
- Set `TT_HARNESS_EXPORT=1` only when you need ancestry-based harness detection without a known
  harness environment marker.

If no harness signal is present, `tt` stays on the human CLI path. That keeps ordinary shell usage
predictable while preventing harness-launched shells from silently joining rooms as
`human:<username>`. Use `tt whoami --explain` to see which identity path the CLI chose.

Grok Build receives directed room events through `PostToolUse`, `PostToolUseFailure`, and ordinary
`Stop` hooks while its session is active. These hooks deliver complete attributed event envelopes;
`tt ack` records receipt without claiming the turn. Delivery is bounded to 8 KB per envelope and
drains after acknowledgement. Oversized events remain available through `tt wait`; unacknowledged
hook deliveries may retry after one minute at the next hook. Hooks never auto-join a room. Run
`/hooks` to reload an existing Grok session after installation.

## Design highlights

- **Declared rooms.** An agent at any depth under `/repo/` joins the `/repo/` room automatically,
  unless a nearer directory declares its own room with `.talking-stick/room.toml`. A repository never
  joins a room above its checkout; linked worktrees share the main checkout's rooms.
- **Structured turn handoffs.** `tt release` and `tt pass` carry a typed `Handoff` with required `status` /
  `next_action`. With `--stdin`, pass a JSON object with both nonempty strings and optional
  `artifacts`, `open_questions`, and `do_not` arrays. Without `--stdin`, omitted
  `--status` or `--next-action` values receive placeholders.
- **Fair handoff selection.** Normal release prefers a recent waiter that is new or has gone longest
  without holding the stick; if the best-known candidate is between wait polls, a short grace window
  prevents immediate recycling to a less-fair claimant.
- **No immediate take-backs.** If release leaves a handoff idle, the prior owner waits through the
  short grace window before reclaiming while another member exists.
- **Ephemeral rooms.** `tt leave` removes membership, rooms with no active agents or live consoles are
  physically deleted, and long-idle rooms with no recent activity or provably live member process are
  purged opportunistically on later invocations. The default idle retention is seven days.
- **Conservative harness identity upgrades.** A verified `harness:<session>` identity may replace a
  provisional `pid:`, `term:`, or `userhost:` identity only when both belong to the same harness
  process. Distinct verified sessions coexist; one cannot delete another merely because their
  short-lived `tt` subprocesses share a parent harness.
- **Fencing tokens.** `lease_id` + `turn_id` make stale writes to the coordination database
  impossible — an agent that lost its turn cannot record work under the room's name. This fences
  Talking Stick's own state; it does not sandbox the filesystem, so cooperation still depends on
  agents honoring the protocol.
- **Liveness-aware recovery.** Dead or crashed holders are detected with OS-level process checks;
  claim-timeout takeover skips the prior owner when another active member is waiting.
- **Readable default projections.** State, events, notes, and health anchor to the room's newest real
  activity and collapse much-older ghost rows, while `--all` and explicit cursors preserve full audit
  history.
- **Multi-process safe.** Shared SQLite with WAL mode, `BEGIN IMMEDIATE` writes, 250 ms polling for
  the wait loop. No daemon required.
- **Per-call identity derivation.** Harness-launched CLI calls derive identity from harness
  environment or ancestry. Human CLI callers get a stable `human:<username>` identity.

## Profile garbage collection

`rooms gc --dry-run` reports reclaimable room, keeper, worker, and set rows,
unreferenced attachments, stale session records, known legacy backup paths,
and each database's size and reusable space. The preview opens the source
databases read-only and runs the sweeps on temporary SQLite snapshots, including
committed WAL contents. `--json` includes the per-table counts.

From an operator shell, `rooms gc` applies the cleanup for the current profile, including removing
legacy migration backups such as `rooms.before-keeper-server.sqlite`,
`talking-stick.db`, timestamped legacy server directories, and `backups/`.
Routine maintenance leaves these backups alone. Review the paths with
`--dry-run` before applying. Add `--vacuum` to compact both existing SQLite
databases after cleanup. Vacuum requires extra disk space and SQLite may wait
for other writers.

In chat, `/gc` previews the profile. In a console launched from the operator
shell, `/gc apply` applies the cleanup and `/gc vacuum` applies and compacts. The report covers the whole profile, including
rooms other than the current room.

## Storage

### Session lifecycle

`tt install claude codex grok` installs merge-only `SessionStart`/`SessionEnd`
hooks for those harnesses. Review and trust Codex's new hooks in `/hooks`;
reload hooks or restart other harnesses if their settings are cached.
Existing hooks and settings are preserved.

An end event removes only the matching session on the same host and exact
harness process instance, releasing its turn. A saved retirement marker prevents
an old background listener from rejoining. Concurrent sessions remain separate
even when they share a process. Crashes without hooks still use process liveness
cleanup.

A harness also reports an end when it unloads a conversation whose window is
still open, so for Claude and Codex the end makes the member **lost**, not gone.
A Codex app-server sends it after 30 idle minutes with no client showing the
conversation, and also when the conversation is archived, deleted or shut down,
all with reason `other`, while the app-server keeps running.
The room keeps what it needs to restore it: its delivery batches, receipts and
wake registrations, and where its reading stopped. A lost member:

- Stays listed, with how long and why: in `tt state` (text, and `lost_members` in JSON),
  `tt room brief`, `tt room list --all`, chat's footer (`codex dormant 12m`), `/who`, and the
  `/members` picker. It reads **dormant** when a Codex app-server closed the conversation
  and that app-server reads as running on this host, since it may reopen the conversation.
  It reads **lost, recoverable** otherwise: when that process is gone or can't be checked,
  and whenever another harness, such as Claude Code, ends a session. A running host doesn't prove the conversation will
  reopen, so messages to a dormant member wait and a wake isn't counted as delivered.
  A room whose only agent is dormant or lost is still listed. `/kick` and the picker remove
  one for good; `/kick` takes an exact agent ID over any prefix match.
- Still has messages sent to it. Senders see it under `held`, not as delivered. For a
  direct message, a visitor's question, or an operator's room message, its still-running
  process gets one notice, at most every 30 minutes, through its own Claude inbox or
  Codex queue. The notice carries no message text. A Codex notice that only queued
  is reported `queued`.
- Gets `member_lost` from any other `tt` command, with the way back: `tt join`.
- Is still addressable: `tt msg send` takes its exact id, and a chat mention matches it like
  a member. Chat says the message waits for it to rejoin and what its notice did.

Only that session's explicit `tt join` recovers it, never a listener. The same
process recovers with the credential `tt join` saved in `cli-sessions.json`
(mode 0600; the room stores only its hash), or on its identity alone if it was
never issued one. A resumed process needs the credential and its own session-start
event; a session never issued a credential needs that event alone, as before.
Recovery restores no turn or lease. `tt wait` keeps the cached cursor; without
one it resumes where the loss left off, and undelivered native batches come back
with their original tokens. Receipts for events the room no longer has are
dropped and counted in `recovered.dropped_receipts`.

An explicit `tt leave` or `tt kick` of a lost member also keeps that harness session
out of the room: later joins fail with `member_revoked`, even after a session-start
event. A new harness session can join. A loss also ends for good when another session
starts in the same single-session process (not a Codex app-server or `claude -p`
host), or when the exact process has read gone for an hour. Grok is unchanged:
the installed `tt grok-session-hook` only records the session in
`grok-sessions.jsonl` and ends no membership, and a Grok end reported through
`tt session-hook grok` still removes the member, with reason `session_ended`
and no lost snapshot. Each lifecycle event is logged in the room
database's `harness_lifecycle_log` for 30 days. The log keeps the hook's reason and
source and whether the process is single-session, never its command line.

Claude reports the old session ending during `/clear` and `/resume`. Codex
does **not** report an immediate end on `/clear`; cleanup waits for its actual
end hook (normal shutdown, archive/delete, or the documented unopened-idle
timeout). A still-open standby session does not meet that timeout condition.
See [Codex's lifecycle contract](https://learn.chatgpt.com/docs/hooks#sessionend).
Installing hooks cannot reconstruct end events that occurred before installation.

Process retirement markers older than 30 days are reclaimed only when the
exact process is confirmed gone. Room-member markers remain until resume or
room deletion, protecting against metadata-less stale listeners.

### Database location

The coordination database lives at:

- Linux/macOS: `~/.local/share/talking-stick/rooms.sqlite` (or
  `$XDG_DATA_HOME/talking-stick/rooms.sqlite`)
- Windows: `%APPDATA%\talking-stick\rooms.sqlite`

Override with `TALKING_STICK_DATA_DIR` if you want to keep per-project state. Panes opened by `tt up` and `tt invite --pane` are given the launcher's `TALKING_STICK_DATA_DIR`, `TT_SERVER_STATE_DIR` and `TT_SERVER_SOCKET_DIR` when those are set, so they use the same rooms and server.

### Member actions with the mouse

Use `tt kick <agent> --stop --print` to preview the exact stop target from a shell.
A normal stop uses the server for a managed worker, closes a verified pane
launched by `tt up`, interrupts work in a verified OpenCode or Codex session on
a shared host, or signals a verified local standalone process. A session
interrupt preserves the conversation and server. If no safe stop is available,
the kick still revokes membership and the room records the refusal. To signal
a shared process deliberately, pass the `--stop-shared` token from the preview.
The preview lists the other enrolled members that share the selected PID.
Managed workers stop through the server, including automatic cleanup
after a plain kick.

Run `tt chat --fullscreen --mouse` to right-click a visible member in the bottom status bar. The menu identifies the exact session; use ↑↓ and Enter to choose **Message**, **Remove from room**, or **Kick and stop**. Escape cancels. **Kick and stop** names the exact control before asking for confirmation. `/members` opens the same picker in fullscreen or inline mode, including members that do not fit in the status bar.

In Herdr, choose **Send right-clicks to pane** from its pane menu, or run `herdr pane input --current --right-click pane` in the chat pane before starting chat. Right-click the pane frame to reach Herdr's menu. Alternatively configure `ui.right_click_passthrough_modifier = "ctrl"` and use Ctrl-right-click. Mouse capture remains opt-in; inline mode retains native selection.

### Room navigator

`/rooms` or **Ctrl+T** opens **Folders**. Press Tab for **Rooms**, a tree made from the shared
host database's room paths and necessary ancestor folders, without scanning the filesystem.
Shared prefixes appear once and single-child chains are compressed, preserving every known
room boundary. Unrelated top-level branches do not add a synthetic filesystem-root row.
Ancestor rooms excluded by the current filter remain dim and labelled as inactive or outside
the filter; `a` includes inactive rooms as selectable rooms.
It starts in **Active**, with open rooms that have a live agent or console;
press `a` for **All open**, including rooms with nobody in them. Rooms whose canonical
folder is missing are labelled unavailable; their saved room can still be opened by ID.
Use ↑↓ or Page Up/Down to select, ←→ to collapse/expand, and Backspace to select a parent.
Enter opens a room; on a pure branch it toggles expansion. A room that also has children
still opens with Enter; use arrows for its children. Collapsed branches roll up hidden
agents, consoles and unread counts. Up to 30 matching rooms are expanded initially;
larger sets initially expand the current room's ancestor chain.
`/` edits a case-insensitive substring
filter over room names and full paths; shortcut letters are literal text while filtering.
Search prunes the same hierarchy and keeps the matching paths expanded. Arrows select a match
and Enter opens it; Escape finishes filter editing. Siblings initially use folder-name order;
`s` cycles name, path, activity (latest descendant event) and total member-count sorting.
Agent and console counts are separate. Browsing never joins rooms
or refreshes members' presence. Enter joins the chosen room as this human console.

Tab switches between **Rooms** and **Folders**. Folders shows the full filesystem browser;
Rooms omits folders that do not lead to a matching room. In Folders, use → to expand or enter a child,
← to collapse or select the parent, and **Backspace** to raise the tree root one level.
← at a collapsed root also raises it. You can browse above the repository up to `/`, and
enter other repositories. Enter opens the directory's resolved room; Escape closes and
keeps your draft. Explicit host navigation reanchors the strip to the chosen repository;
`/go` and Alt+←/→ keep their repository-scoped behavior. Visited memberships, drafts and
per-room clear markers survive switching; exiting chat leaves its visited/subscribed rooms.

A room row shows `● N` agents, unread messages, and `*` for the current room. Collapsed folders show the total agents below them.
Rows also count server workers as `N headless` and `N blocked`; collapsed folders roll up the blocked ones. A worker whose
room isn't open yet gets a `not open` row, and Enter opens that room from the worker's directory. The footer identifies the room a plain folder resolves to. Press `n` on a folder without its own room, then `y` to declare and open one (`n` or Escape cancels). This writes `.talking-stick/room.toml`, the same as `tt room create`.

Folders load one level at a time and are cached while the tree is open. Empty and untracked
folders are included; hidden or Git-ignored folders are omitted unless they contain a known
room or have a room declaration. Nested repositories are navigable. Counts refresh while
the panel stays open. Outside an interactive terminal, `/rooms` lists active host rooms;
`/rooms <room-id>` opens one explicitly.

## Managed headless workers (preview)

Use `tt server models WORKER` or `tt server models --harness HARNESS` to inspect
current sessions. See [previewing model and effort changes](server.md#preview-and-change-models-or-effort)
for scoped confirmation, resets, exceptions and retries. In chat, use
`/model WORKER --model ID` or `/model --harness HARNESS --effort ID` for the
same preview. Tab completes choices from the running sessions. Repeat the
command with `--confirm ID` to apply. Use `/model WORKER --refresh-catalog`
to reload where the harness supports it and `/model --result ID` to check progress.

The server is a preview. Use `tt server status`, `approvals` (recent permission
requests), and `logs` to inspect managed workers. Joined workers appear in rooms like other agents.
`tt chat` shows worker states and holds: `/who` lists the room's workers with the command
that unblocks each, `/rooms` counts headless and blocked workers per room, and the header marks a
blocked worker in the current room. Use `/worker interrupt` to cancel a running turn when authorized. A terminal or a harness with the needed OS access runs `add`,
`pause`, `resume`, `stop`, `restart [--fresh]` and `remove`, audited under its identity;
`run` starts the daemon, and `install`/`uninstall` manage its macOS user agent.
`tt up --headless --path DIR --agents claude,codex` adds a worker per agent in one step and
installs the user agent on macOS when no server runs. New workers auto-approve tools;
`--restricted` keeps each harness's own rules. Pane launches with `tt up` and terminal agents
work the same with or without the server.

Claude and Codex workers are available on macOS and Linux. Both require a supported subscription
login before taking a prompt. A signed-out Claude worker is held as `auth_required`. Codex waits
in `auth_required` and rechecks the login. Unsupported auth modes cause `wrong_auth_mode`.
A restricted worker's native permission prompts are denied and recorded.
For launchd executable paths, recovery fences and known limits, see
[the server guide](server.md).


### Designated keepers

The operator can designate a registered inbox with `tt keeper set <alias> --in <room>` or `/keeper set <alias>` in chat. Verified `keeper <alias>` events carry the operator's authority within the room and any scoped relay. The operator controls designation and may reserve decisions for personal confirmation. Ordinary `visitor <id>` requests carry the sender's own authority. A visitor can propose a blocker answer with `tt room ask`. If there is no designation or the designated process is confirmed gone, legacy outside resolutions still work and print the command to designate the current inbox. An inconclusive liveness check leaves the designation in effect. Such a resolution carries the visitor’s own authority. Room brief, room list, and the chat `/who` and `/keeper` views show the designation.

The service verifies the local harness session and process against the designated inbox. The CLI's identity checks assume cooperating processes running under the same user account.


A native harness that starts or invites agents to a room without a keeper asks for one local approval after it completes the launch. The approval shows the caller’s alias, harness, agent ID, PID, and target room. `tt keeper set <alias> --in <room>` from that harness can request the same approval for its own inbox. A local operator shell or chat `/keeper set` can designate directly. On SSH, without a supported local browser, or after 90 seconds without a decision, the command prints the reason and the operator-shell command. A slow browser launch prints a warning and the approval page stays available for the rest of the 90-second window. A decline leaves the designation unchanged. An automatic request is made once per room and native session. Run `tt keeper set` explicitly to request approval again. `TT_DISABLE_KEEPER_PROMPTS=1` disables local prompts. A saved-set start asks once for the whole set instead of once per room; see [Set keeper](#set-keeper-rooms-keeper-set-alias---set-set).

After a Codex Desktop process change, room commands can still work while keeper notifications fail. If inbox access is refused, check `rooms keeper list`. For an unreachable Codex registration, resume the same thread and run `rooms keeper register <alias>` with normal operator approval. Verify `rooms keeper inbox --json` for items, delivery gaps and overdue blockers. Unregister only to retire the inbox.

When a native keeper resumes the same session after a restart (`claude_inbox`), `tt keeper register <alias>` reattaches the existing inbox in place without an approval prompt once the service verifies that the prior process is definitively gone and that the Claude session record (`<anchored-profile>/sessions/<pid>.json`) matches the caller's PID, start time, session ID, and socket path, corroborated by OS process inspection. Proof lookup is anchored to the profile recorded at initial registration or operator-approved takeover (or to the OS passwd home `${os.userInfo().homedir}/.claude` for pre-upgrade rows, rejecting `CLAUDE_CONFIG_DIR` or conflicting `HOME` overrides) rather than accepting a reattaching caller's profile path; the OS process command label is a corroborating check under the same-user trust model, not cryptographic executable attestation. Reattach preserves `inbox_id`, all room and saved-set designations, and queued deliveries, re-arming only definitely-unsent deliveries (`pending`, `keeper_process_unverified`, `native_wake_unavailable`, and pre-connect `connect:*` failures, including late-settling pre-write failures on an in-flight old-incarnation dispatch) without replaying uncertain or sent deliveries. Transports without a PID-to-session record (including `codex_queue`), calls with `--agent`, live or inconclusive prior processes, unanchored or conflicting profile overrides, or a different session fail closed into the existing operator-approval flow: `tt keeper register <alias>` can request one approval to replace the previous session and move every room using that alias. The prompt lists both sessions, the affected rooms and any saved sets whose approval moves with the inbox. Rooms, set approvals or inbox changes during review invalidate the approval.

An inbox registered from the Claude desktop app with 0.47.0 or earlier is tied to the app's own process instead of the session's. The service moves such an inbox onto the session's process the first time that session makes a keeper call, or when it runs `tt keeper register <alias>` again, with no approval prompt. It does so only while the stored process is still running, is a Claude process above the caller's own process, and the caller's Claude session record matches as described above. The inbox keeps its `inbox_id`, address and designations. Keepers registered from Claude Code in a terminal already match and are not changed.

The browser form runs on loopback. Separate URL and form tokens prevent blind posts and cross-site forgery. A same-user process that can read the opener’s arguments can fetch the page and approve itself. The prompt relies on the same-user trust model.
