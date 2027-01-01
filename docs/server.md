# Managed headless server

The optional server is a CLI preview for trusted local use on macOS and Linux. It starts
and keeps its own Claude, Codex, Grok, Antigravity, and OpenCode workers running under your harness settings and subscription
logins. Terminal agents and `tt up` use their existing pane workflows. The server owns only
the processes it starts. Its process groups provide lifecycle control.

`rooms` and `tt` are the same program; this guide writes `tt`.

New workers approve their own tool use by default and run with the OS access of the account that
starts them, because nobody is at a headless worker's keyboard to approve a prompt. Add
`--restricted` to keep each harness's own permission rules instead (see
[Permissions and environment](#permissions-and-environment)).

## Start a headless room

One command starts a worker for each agent in a folder, and the server if none is running:

```sh
tt up --headless --path ~/dev/ai/shrooms --agents claude,codex
```

- `--agents` takes `claude`, `codex`, `grok`, `agy`, and `opencode`. Without it, `tt up` uses the agents saved
  with `tt up --save`, or Claude and Codex where installed.
- Workers are named after the room, such as `shrooms-claude`, and use the folder as their working
  directory, so they join that folder's room. Running the command again leaves a worker that is
  already set up for that folder and agent alone, under whatever name it has. A name already used
  by a worker in another folder is refused and nothing is added; choose another with `--prefix`.
- `--restricted` adds workers under each harness's own permission rules. `--print` previews the
  workers and the server step without changing anything.
- On macOS, if no server is running for this data directory, the command installs and starts
  the server's user agent, as `tt server install` does, and says so. `tt server uninstall`
  removes it. Setup is serialized per user, and it never boots out a loaded agent. It leaves
  alone a user agent that serves another data directory or state folder, one whose plist doesn't
  say which, and one that is loaded and still starting. If launchctl fails, for example in a
  sandboxed desktop app shell, the workers stay added and the result names the command to run.
- On Linux, run `tt server run` in a terminal and leave it open.
- When the caller's PATH has no `tt`, as in some desktop app shells, the workers and the user agent
  get `~/.local/bin` (or the running executable's folder) at the front of their PATH.

To move the room's workers into terminal panes later, keeping each conversation, run
`tt up --panes` from a Herdr or tmux pane (see the reference, "Move a headless room into
panes"). Each worker is stopped with reason `pane_handoff`, which is not a room departure:
`tt server resume <worker>` continues the same session if you want it headless again. While the
move is in flight the stopped worker keeps its harness seat. Its steps are `pane_handoff` rows in
the server database's audit table, one per step.

A manager session with the `rooms-keeper` skill runs this command when you ask it to start a room,
then reports on the room and sends it work without joining.

### OpenCode workers

Install the skills with `tt install opencode` and sign in with Anthropic or OpenAI OAuth in
OpenCode 2.4 or later. Start with `tt up --headless --agents opencode`. The worker starts its
own native server and verifies the endpoint and OAuth credential on each model request,
including title generation and native child sessions. It runs with OpenCode's built-in
plugins and the worker's own request guard. Its tool permissions follow the same
`--restricted` option as other workers.

To pick a specific subscription model, use
`tt server add <worker> --harness opencode --cwd <absolute-folder> --model <provider>/<model>`.
If PATH has only OpenCode 1.x, set `OPENCODE_EXECUTABLE` to the absolute 2.4+ binary path
before running `tt up`, or pass `--env OPENCODE_EXECUTABLE=literal:/absolute/path` to `tt server add`.
`tt chat` shows the worker under `/who` and counts its holds under `/rooms`.

## Automatic cleanup after leaving a room

The server stops an enrolled worker when it leaves or is kicked, or its room is
removed. Lost memberships get two minutes to recover. Restarting or rebinding a
worker keeps the new generation running. If another room member already shares
the same host process, cleanup waits until that member leaves.

To move a worker to another room without stopping it, join the destination
directly with `tt join --in <room>`. A separate `tt leave` can stop the worker
before it joins the destination.

A managed worker that never joins is stopped after the same two minutes, unless
another live generation shares its process. While its enrolment turn is still
running it gets up to ten minutes, so a harness that first compacts a resumed
conversation is not cut off before it joins. That stop is recorded as
`join_timeout`, not as a room departure, and the worker is held as
`bootstrap_failed`, so the stop is shown. `tt server resume` can start
it again. The decision re-reads the worker after its probe, so a restart or
resume during the probe is not overwritten. Whether it has joined is read
under the room write lock and held until that stop commits, so a join cannot
land between the empty snapshot and the stop. A launch that never reports a
native session id is matched by its endpoint and process, and it still times out
when that process has not joined. `tt server stop` records a
departure for the desired version it stops. Resuming that same generation
removes the marker. A real leave or kick is kept, and `tt server restart`
does not record one. The departure matches that generation's process, so a
later generation started after the process exits is not a room departure and
does not need `--fresh`.
A shared process is stopped only when every live generation on it is itself
eligible for this cleanup. One generation that is still a member keeps the
group.

Run `tt server gc --dry-run` to see eligible worker generations and detached
guardians whose lease ended. The same checks run automatically. Server status
and chat `/who` show why a worker was stopped, and the server records each
cleanup in its audit log. A worker stopped after a room departure needs a new
native session. Run `tt up --headless` for the same workspace and agent, or use
`tt server restart <worker> --fresh`. Both keep the worker's saved settings.

## Start and inspect a worker

`tt server add` checks the executable when its path or PATH is fixed by the worker's
settings. The daemon checks inherited paths when it starts the worker. An unavailable
executable holds the worker as `start_failed` after one attempt. At startup the daemon
rechecks executable holds and repairs older ones recorded as `crash_loop`. When status
shows `executable_ready`, run `tt server resume <worker>` to start it. In `tt chat`,
`/who` shows the same recovery instruction.

1. Sign in to your harness with your account. Install its `rooms` skill
   with `tt install claude-code` or `tt install codex`. A restricted Claude worker also needs
   `Bash(tt:*)` in your Claude settings, plus a read of the bundled skill that the worker's start
   prompt names. For a default install, allow
   `Read(~/.local/share/talking-stick/**/skills/rooms/SKILL.md)`, which covers both the
   `current` link and its release target. For a source checkout, allow
   `Read(//<checkout>/skills/rooms/**)`. The server denies anything a restricted worker's
   settings don't allow, including its own `tt join` (see [Claude workers](#claude-workers)).
2. From a terminal or harness, add a worker with the absolute path of its workspace. Choose one of these examples.

   ```sh
   tt server add reviewer --harness claude --cwd "$(pwd -P)"
   tt server add coder --harness codex --cwd "$(pwd -P)" --restricted
   ```

3. Run `tt server run` and leave it open. From another terminal, use
   `tt server status` to check startup and `tt chat` in the repository to see the worker
   after it joins. On macOS, see [Commands](#commands) for the optional user service.
4. Use `tt server stop <worker>` when you are done. A normal restart uses the same
   conversation. Use `tt server restart <worker> --fresh` to start a new one.

The first example auto-approves tools with your account's access. The second keeps Codex in a
workspace-write sandbox that asks on request, and the server declines whatever still asks.
Explicit options still work: `--permission-mode` for Claude, Grok and Antigravity, or
`--sandbox` with `--approval` for Codex, for example `--sandbox workspace-write --approval never`
to run Codex unattended inside its sandbox. To let one bot launch workers without a console step,
give its process access to the server state and run the same commands through that process.
Each worker gets the rooms skill bootstrap for the room resolved from its workspace.

`tt chat` shows each worker's state:

- The footer shows a joined worker as `working <duration>` while its turn runs (with `(<n> queued)`
  when envelopes are waiting behind the active turn), instead of `standby`.
- `/who` lists the current room's workers, joined or not, with its state, turn duration, queued count,
  unrestricted permission mode when set, and the action that unblocks it.
- `/rooms` counts running headless workers in each room, and held, stale, folder-missing and
  blocked ones apart from them. A worker whose room isn't open yet gets a row of its own, and
  Enter opens that room.
- The header shows a short marker while a worker in the room is blocked.

`tt server status` shows the same states with process detail. When a worker is waiting or
held:

| Status | What to do |
|---|---|
| `auth_required` | Sign in to the harness in the worker’s profile with supported credentials. After signing in, run `tt server resume <worker>` to clear an existing hold. A waiting Codex generation that is not held rechecks the login itself. |
| `wrong_auth_mode` | Sign in to the worker’s harness profile using a supported subscription authentication mode. After signing in, run `tt server resume <worker>`. |
| `provider_exhausted` | Structured provider usage or quota exhaustion was reported on an ACP `session/prompt` rejection (`grok` or `antigravity`, via allowlisted structured fields rather than bare HTTP `429`, ACP v1 `-32000` auth, generic `-32603`, or free-form message text). Uncertain inputs and unacknowledged deliveries are preserved and never replayed automatically. Restore provider usage/quota availability, then run `tt server resume <worker>` (this does not replay uncertain inputs). Correlated ACP `session/prompt` rejections with ACP v1 `-32000`, HTTP `401`, or allowlisted structured auth tokens move to `auth_required` without draining further queued prompts; providers that report auth failures only in free-form `error.message` text are classified as generic `rejected` errors rather than `auth_required` to avoid matching echoed prompt content. |
| `auth_check_failed` | Transient hold: the subscription status check could not complete after bounded retries (never started without confirmation). Run `tt server resume <worker>` to retry with the same conversation. |
| `start_timeout` | Transient hold: the startup handshake went unconfirmed after bounded retries. Run `tt server resume <worker>` to retry with the same conversation. |
| `deny_undelivered` | Check `tt server approvals` and `tt server logs`, then resume the worker. |
| `start_failed` | If the executable could not be found, correct PATH or re-add the worker with an explicit executable (see below). |
| `crash_loop` | Check `tt server logs`, fix the cause, then resume the worker. |
| `resume_failed` | The harness rejected resuming the recorded conversation (or a live reconnect failed). Starting fresh drops saved conversation context: use `tt server restart <worker> --fresh` when you want a new conversation. |
| `bootstrap_failed` | Check `tt server approvals` and the worker’s permission settings. Once the worker can join, run `tt server restart <worker> --fresh`. To keep the saved conversation after an enrolment turn that was cut short, run `tt server resume <worker>`: the resumed session is prompted to join again. |
| `keeper_superseded` | The keeper alias this server worker previously held is now registered to another session (for example an Antigravity Desktop or interactive keeper). The server leaves the worker held without spawning or prompting a takeover, and preserves its record without releasing automatically. Nothing to do, or run `tt server stop <worker>` to remove this worker. |
| `folder_missing` | The worker's folder is gone; the record is kept. Restore the folder and the server starts it again, or stop and remove the worker. |
| `protocol_error` (`held: configured model unavailable`) | Set for Grok/Antigravity ACP workers when `rpc.pin_unavailable` is true. Model switches are refused while held and the worker is never removed automatically: check `tt server status` for the configured model, restore its availability before running `tt server resume <worker>`, or if permanently unavailable leave the worker held (preserving its records) and start a separate worker. |

### Messages during a long turn

Codex can take room messages into a running turn. An Antigravity worker is shown
them by its installed hook before each model step, and a Claude worker after its
next tool call. A single long tool call still delays a Claude worker. Grok and
OpenCode workers get them only when the turn ends. If one of those is busy and a visitor or
keeper request cannot wait, move it with `tt msg handoff <request-id> --to <agent>`.
That works only while the busy worker cannot have received it. For any other
message, ask another member and say that the first one is still queued.
Interrupting the worker also frees its queue, but cancels its current turn.

### Tool time and waiting input

While a tool is open, status and chat show its elapsed time separately from the
turn age and last reported activity. A quiet tool can be healthy. A waiting
message is an intake the server has not sent yet or the harness says is queued.
Status JSON includes `oldest_queued_at` alongside `queued_inputs`. Written but
unconfirmed input is not counted as waiting. Uncertain inputs are reported
separately and are not replayed automatically.

When a restart or crash cuts a turn short, `uncertain` counts only messages the
worker never acknowledged. One it did acknowledge shows as `received, turn cut
short` (`received_unfinished_inputs` in JSON) until a later turn succeeds. A
failed or interrupted turn does not clear it, and neither do the server's own
startup and acknowledgement prompts. The message arrived, but check what was done
about it: receipt does not mean the work was finished.

A worker acknowledges each delivery with the `tt ack <token>` its envelope names.
Until it does, the server sends it nothing newer. When a worker goes idle with a
delivery still unacknowledged and unread room work behind it, the server writes
it one reminder naming that command. The reminder never repeats the delivery's
content and is sent once per delivery. The state is shown as
`delivery held: waiting for ack of <token> since <time>` in `tt server status`
(`held_delivery` in JSON), in `tt room brief` (`delivery_held` on the member), in
`tt chat`'s `/who`, and as a `held_delivery` need in the portal. If the worker
ignores its reminder, the operator runs
`tt server steer <worker> "Run: tt ack <token>"`.

The server posts at most one `long_tool` notice per turn, one `model_silence`
notice per turn, and one `queued_input` notice per sustained queue episode to
the room's designated keeper while the worker is busy. Notices and the portal's
matching needs require real silence (`last_progress_at`) to reach the threshold:
heartbeats (`session_update` and content-free `tool_output`) refresh
`last_model_activity_at` for liveness without resetting attention silence, while
real model text/thought/plan output, tool starts/ends, and genuine progress
reset it. Defaults are 30 minutes for a tool, 5 minutes for model silence
(`phase=model`, even with no queued inputs), and 15 minutes for waiting input.
Set the server environment variables `TT_SERVER_LONG_TOOL_MS` or
`TT_SERVER_QUEUED_INPUT_MS` to positive milliseconds to change the tool or queue
thresholds; model silence uses a single 5-minute threshold across the daemon,
snapshots, CLI, chat, and portal. The server checks them on its normal tick. A
bounded tool title, when supplied by the harness, goes only in the designated
keeper's delivery. Raw command arguments and tool output are not collected by
this feature.

Time the computer spends asleep does not count. The server marks the time every
five seconds, and a gap of more than 30 seconds is taken as sleep and kept in its
database for a week. For two minutes after such a gap it reports and interrupts
nothing, so workers can reconnect. Idle room checks and goal report reminders
leave sleep out too. Overdue blocker checks wait out the two minutes but keep
their real age. A server that was itself stuck for that long looks the same as
sleep, which can delay a notice but not cause one.

By default, nothing stops, restarts, or interrupts a worker automatically on
model silence: `model_silence` only notifies once per stalled turn (excluding
keepers, bootstrap turns, held/stopping/unknown workers, active tools,
permission waits, and archived/closing/moving/shared rooms). An operator may
explicitly opt a room worker into at most one bounded turn cancel per stalled
turn via `tt server add ... --auto-interrupt-stalled`,
`tt server stall-interrupt <worker> on|off`, or `/worker stall-interrupt <worker> on|off`
in `tt chat` (visible in `tt server status`, `tt server turn`, `/who`, and both
portal themes). Opt-in stall auto-interrupt rechecks handle, generation,
session, `desired_version`, native turn, liveness, room scope, and pending
controls before cancelling the turn; if cancel is blocked by a cancel-only gate
(such as a timed-out probe or pending model/control request) while the turn is
still silent and eligible, it falls back to one default sanitized notice.
Auto-interrupt preserves the session, never restarts automatically, never
replays uncertain inputs, and if cancel is unconfirmed or unsupported, directs
the operator to `tt server interrupt <worker> --or-restart` to cancel or, if
unconfirmed or unsupported, restart on the same session. For waiting input, the
keeper can recommend `tt server steer <worker> "<message>"` or
`tt server interrupt <worker>` when urgent, or `tt server restart <worker>` if
stuck to resume the same native session.

### Idle-room checks and overdue-blocker sweeps

The server monitors open rooms with open goals for stalls and open blockers for overdue dispositions on its normal tick:

- **Idle-room checks**: When an open room with open goals makes no progress for 15 minutes, the server wakes the room's current liaison (`room_idle_check`). If another 15 minutes pass without progress (or when no liaison is live or the wake fails), the server escalates once to the room's designated keeper. If every open goal is genuinely waiting on unchanged human decisions, the room can record `tt room idle-wait --episode <key> --goals <G1,...> --blockers <B1,...> "<reason>"` so silent rechecks pause while the wait remains visible in chat, `/goals`, and `tt room brief`.
- **Overdue-blocker sweep**: Any blocker left open past 15 minutes triggers one combined recheck to the room's designated keeper, and `tt keeper inbox` lists overdue open blockers (`overdue_blockers`). After asking the operator, the operator or designated keeper can defer reminders with `tt blocker wait <B<N>> --until <duration|ISO> --asked-operator "<reason>"` (or `/blockers wait` in chat); the blocker stays open and the wait reason is visible only to the operator shell and the designated keeper. Blockers raised before upgrading to `0.52.0` do not trigger overdue reminders.
- Both intervals restart after a room is reopened, resumed, restored, or moved, and stay quiet on both ends of a move until it finishes.

### Running, held and stale workers

Running totals in `tt server status` (`Workers: … running`, and `summary` in `--json`),
`tt status <set>`, chat `/set` and chat `/rooms` count only workers that should run and can.
Held, paused and stopped workers, and workers whose folder is gone, are counted on their own
as held, stale and folder missing.

Every worker reports `folder_missing` (its `cwd` is gone), whatever hold it already had: a
worker held for `auth_required` whose folder then disappears keeps `hold_reason:
"auth_required"` and also shows `folder_missing: true`. The server never replaces an existing
hold with `folder_missing`.

A worker is **stale** (`stale: true`, with one `stale_reason`) when it looks abandoned. The
first rule that applies wins:

1. `folder_missing`: its folder does not exist.
2. `room_missing`: it is held, and no open room matches its folder (the room `tt join` there
   would use). Readers that have no room database leave this unknown rather than guess.
3. `held_across_restarts`: it has stayed held across at least `STALE_HOLD_BOOT_COUNT` (2)
   server startups. `workers.hold_boot_count` counts those startups and returns to 0
   whenever the hold clears: on resume, restart, an automatic release such as a restored
   folder, or any other writer.

Nothing removes a stale worker automatically. Its status line shows the choices: restore the
folder, then `tt server resume <worker>` (or the hold's own command, such as
`tt server restart <worker> --fresh`), or remove it with `tt server stop <worker>`, then
`tt server remove <worker>`.

At startup the daemon serializes worker launches one at a time (including auth checks) and spaces subsequent due workers apart so a machine reboot does not stampede harnesses. Transient startup timeouts and uncompleted auth probes retry boundedly with backoff and jitter inside the same generation after confirming any spawned child has exited; definite auth failures (`auth_required`, parsed `wrong_auth_mode`) and explicit protocol resume rejections are never retried automatically.

A restricted worker's permission prompts are denied automatically and recorded. See
[Permissions and environment](#permissions-and-environment) for worker settings, and
[Codex](#codex) for explicit paths when using a version manager or launchd.

During a headless turn, `tt server status` and `/who` show the current phase
(`model`, `tool`, or `permission`), the time since the turn began, and the time
since the last observed activity. Every session-scoped harness event — including
ACP `session/update` frames and notifications, stream-json control/progress and
non-delta events, Codex thread/turn notifications, OpenCode session/tool-input
events, and active-turn approval settlements or scoped request refusals — refreshes
`last_model_activity_at` (and `turn.last_event_at`) without adding metadata noise
to the private turn log or resetting an active tool's `tool_started_at` clock. A
quiet tool can still be running. A quiet model phase does not prove the model has
stalled. Status JSON includes `generation.turn` with `phase`, `started_at`, and
`last_event_at` only for an observed active turn. The server database stores only
the activity times and phase. That metadata is also what `/who` shows.

To inspect an individual worker:

```sh
tt server turn my-worker
tt server watch my-worker
tt server watch my-worker --since 42 --json
```

`turn` shows the phase and clocks, the last tool recorded for the latest turn,
the queued count, and a process/CPU sample when available. `watch` reads the
private file directly and follows new events until Ctrl+C. `--since N` skips
events through sequence N. JSON watch output is one event per line. Only the
operator or the verified designated keeper of that worker's room can use
these commands. Here, the operator means a local CLI invocation not
identified as a harness session. It is not a separate OS identity check.
If a worker moves rooms, the
destination keeper cannot read the source room's turn content. A worker whose
turn cannot be bound to one room has an operator-only log.

The daemon writes one `0600` file per worker in the server state directory.
It keeps the current and previous turn, replaces the file at the next turn,
and removes it with the worker. Events are limited to 16 KiB each, and the
whole file, across both turns, to 2,000 events and 2 MiB. The oldest events are dropped first and
`watch` shows a dropped-events marker. The file can contain model text,
tool names, commands and output. The turn log does not copy that content
into the server database, room database, server log or chat. The file mode
is not a wall between same-user processes. Any process running as this OS
user can read the file directly, just as it can read native harness logs.

To cancel a running turn without restarting the worker process or dropping its
session, run `tt server interrupt <worker> [--reason TEXT] [--or-restart]` (or
`/worker interrupt <worker> [--or-restart] [reason]` in chat, or press `Esc` on
an empty draft in chat). Only the operator or the room's verified designated
keeper may interrupt a worker; ordinary room members and keepers of other
rooms are refused. Here, the operator means a local CLI invocation not
identified as a harness session; it is not a separate OS identity check. If the
live worker process is joined to another room, only the operator may interrupt
it. Interrupt requests are stored in `server.sqlite` with the authorized
generation, `desired_version`, room, and keeper process identity, wake the
daemon immediately via a content-free `{ "type": "poke" }` message on the
intake socket, revalidate keeper designation, native room scope, generation,
and `desired_version` at dispatch, serialize per worker (holding the intake
drain fence through any `--reason` delivery), and report `interrupted`,
`not_busy`, `unsupported`, or `unconfirmed`. When confirmed, the process,
session, and generation stay intact, pending permission requests are settled as
denied, any `--reason` is delivered to the worker first, queued room inputs run
next, and one `worker_interrupted` event is recorded in the room. Unconfirmed
or unsupported interrupts never restart the worker unless `--or-restart` is
passed (which requests a restart on the same session without `--fresh`, only if
the worker is still on the authorized generation and `desired_version`).

Use `tt server steer <worker> <text>` or `tt server steer <worker> --stdin` to
give a worker a new direction. In chat use `/worker steer <worker> <text>`.
The operator or the room's verified designated keeper can steer. The body
must be non-empty and at most 8 KiB of UTF-8 text. Codex can accept a steer
into its exact running turn. Other harnesses take it as the first prompt of
the next turn, before ordinary waiting room inputs. An idle worker starts
a turn immediately. A steer is not an answer to a permission prompt.

Use `--interrupt` before the chat text or as a CLI option to request a
confirmed interrupt first. If it is not confirmed, no steer is sent. A
steer never restarts a worker, carries over to another generation or retries
an ambiguous write. If a restart is needed, restart or interrupt separately
and send a new steer once the worker returns.

The command waits briefly (override with `--timeout S`) and returns the delivery
receipt or a queued request ID. Use `tt server steer --status <request-id>
[--wait S] [--json]` for the final receipt. Accepted means the harness started
or joined a turn, not that the worker acted. Waiting steers are counted
separately in server status, `tt server turn` and chat `/who`. The turn view
also lists the latest ten receipts without their bodies. The body is cleared
from the control row when settled. The authorized room gets a
`worker_steered` event with the outcome and a bounded excerpt that wakes
nobody. Steer receipts are not visitor replies and do not use `tt room replies`.

## Preview and change models or effort

Use a worker ID from `tt server status` for one current session. Use a harness
name to include its managed sessions across rooms, including managed keepers.
These examples inspect a worker and preview a group change.

```sh
tt server models writer
tt server models --harness codex --effort high --except reviewer
```

Choose values from the target's own catalog. Supply `--model ID`, `--effort LEVEL`,
or both. Omitted axes keep their settings. Use `--reset-model` or
`--reset-effort` for a verified default. A reset can send a concrete default to
the current session while clearing the saved pin. Unknown defaults and
incompatible effort pins are explicit exceptions. Use comma-separated worker
IDs with `--except`. Add `--json` for observed, configured, pending and verified
values, individual choices, timing, exceptions and the confirmation ID.

Review the exact worker and session IDs, rooms and replaced pins. From an
operator shell, repeat the preview command with `--confirm ID` to queue the
eligible set once. Changed targets or capabilities require a new preview.
Inspect progress with `tt server models --result ID`. To retry failed targets,
repeat the original preview with `--retry ID` and confirm the new preview.
Already applied, queued, applying and superseded requests are excluded.
Use `tt server model WORKER --cancel` for an idle worker's queued change.

The daemon must advertise model plan support. Busy workers keep their active
turn. Claude, Grok, Antigravity and OpenCode use their existing idle model
controls. Codex sends changes on the next new turn and requires harness
evidence before marking a change applied. No prompt is sent to force that
turn. Stopped, held and external sessions are skipped. Plans never restart
workers, switch providers outside the current policy or create sessions.
A replacement generation invalidates a queued plan.

For a single worker, `tt server model <worker>` shows the thread, last-turn, and configured models plus the live model list, and `tt server model <worker> <model>|--default|--cancel [--mode next-turn|restart|fresh] [--yes]` queues, resets, or cancels a switch (`restart` and `fresh` require `--yes`; `fresh` starts a new conversation). Per-harness timing and gates:

- **Claude, Grok, and Antigravity**: switch a running session **Now** when idle. Antigravity still rejects `--model` at worker add; switch its model after it starts.
- **Codex**: applies model and effort changes on the next new turn (`next-turn`) and requires harness evidence before marking applied.
- **OpenCode**: takes `provider/model` with the default variant only; live switches are restricted to providers permitted by the worker's OAuth subscription policy.
- Model switching is not available on Windows.

### Reload model choices

Run `tt server models WORKER --refresh-catalog` from the operator terminal
or `/model WORKER --refresh-catalog` in chat. A pending reload waits for idle
and never sends a prompt. Inspect again for the fetch time, status and
last error. A failed same-account refresh keeps the last good list visible
and blocks new plans. Missing pins stay configured until explicitly changed.
Unknown settings are read-only. A changed account, label, order, mapping
or default invalidates old confirmations. A new fetch timestamp alone does
not invalidate a plan.

The worker server must advertise `model_catalog_v1`. If it does not, activate
an updated Shrooms server. Reloading a harness catalog does not upgrade
Shrooms. When the adapter reports `restart_same_session`, discovery requires
a separately confirmed restart of that worker with the same conversation.
Reload never initiates a restart or a fresh conversation.

Chat accepts the same scope, edit, exception, confirmation and result options
as `tt server models`. For example, type `/model --harness codex --effort `
and press Tab. Choosing a value stages its ID. Enter previews which sessions
support it. Repeat with `--confirm ID` after inspecting the preview. Use
`/model --result ID` to inspect the request. An option can appear on just
one account, so check the exceptions before confirming.

Catalogs come from each running harness on start and resume. Codex also
refreshes its model list after 15 minutes when idle, fenced by session and
account, giving reloads time to verify the account and distinguishing reload
failures from valid empty catalogs while keeping prior choices visible. Its effort choices and
default come from the model list. Antigravity only supports effort when the
live model IDs and configuration options prove a matching combination.
Its independent effort reset is unavailable. Claude, Grok and OpenCode
currently support model changes only. An empty effort list means the
adapter cannot verify a separate effort control. A new harness release
becomes visible when the running adapter publishes a refreshed catalog.

## Upgrade workers from 0.33

For a worker with a Keychain environment reference or model API credentials, record its options.
Stop it, remove its worker entry, then add it again with the supported subscription and environment
settings. Codex and Grok workers previously used private harness homes. If a conversation cannot
resume from your current home, `restart --fresh` starts a new one.

## Adapters

An adapter speaks one harness's headless protocol. The interface is `src/server/adapter.ts`.

- `start(spec, generation, onSpawn, signal)` spawns and handshakes. It never takes a prompt.
  - The server records the start intent before the spawn.
  - The adapter calls `onSpawn` with the child's pid, process start time and process group the
    moment the child exists, before the handshake, so the child is owned even if the server
    crashes mid-handshake.
  - A child whose handshake fails is stopped before `start` rejects.
- `capabilities()` reports what the adapter has proven: `prompt`, `resume`, `interrupt`,
  `approvals`. False means unavailable, never assumed.
- `submit({ input_id, text, mode })` writes one journalled input. The mode is `start_turn` for an
  idle worker, or `steer` for a busy Codex worker, which joins the running turn. Outcomes:
  - `written`: the bytes reached the pipe;
  - `accepted`: a turn started, or a steer joined one;
  - `queued`;
  - `rejected`;
  - `uncertain`: written but never acknowledged. It is never retried.

  A pipe error or EPIPE alone is not proof that nothing was written.
- `answerApproval(native_request_id, …)` answers on that handle's own generation only, and
  refuses an id the harness no longer has pending. The server uses it to deny every
  permission prompt at once (see "Permission requests").
- `probe()` checks liveness without the model: the process, and a protocol ping where one exists.
- `stop(grace)`: stdin EOF, then the process group, then SIGKILL.
- Adapters drain the child's output continuously and bound their queues. An overflow of protocol
  events is reported as `overflow`, and the server holds the worker. Events are never dropped.
  One line of harness output may be up to 32 MiB, because a harness sends a whole tool result,
  such as a large file it read, as a single line. A longer line is an `overflow`.

### Permissions and environment

Workers use your own harness settings and logins, with these per-worker options on top:

| Harness | Permissions |
| --- | --- |
| Claude | Default `bypassPermissions`. `--restricted` is `default`; `--permission-mode` also takes `plan`. Runs with `--permission-prompt-tool stdio` and your settings (`--setting-sources user,project,local`). |
| Codex | Default `danger-full-access` with approval `never`. `--restricted` is `workspace-write` with `on-request`. Or give `--sandbox` (`read-only`, `workspace-write`, `danger-full-access`) with `--approval` (`on-request`, `untrusted`, `never`). Set on each thread, in your `CODEX_HOME`. |
| Antigravity | `agy acp --stdio` with your Antigravity settings. Default adds `--dangerously-skip-permissions`. `--restricted` leaves Antigravity's own permission rules in charge. |
| Grok | `grok agent --no-leader stdio` in your `GROK_HOME`, with no leader attach and no plugin dir. Default adds `--always-approve`. `--restricted` leaves Grok's own permission rules in charge. |

Workers added before this default keep the permissions they were added with. A Grok worker
added before then has no mode and starts without `--always-approve`. To change a worker's
permissions, stop and remove it, then add it again. It starts a new conversation.

A worker spec stores environment references only: names passed through from the server's
own environment, and non-secret literals. No reference may name a model API key or provider
override (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `XAI_API_KEY`, `GROK_API_KEY`,
their `_AUTH_TOKEN`, `_ADMIN_KEY` and `_BASE_URL` forms): `add` refuses one, and so does every
start. At each start the server adds the runtime `server_env`:
- the server's own `TALKING_STICK_DATA_DIR`, for every worker, so its tt calls land in this
  room database;
- the endpoint and delivery token, for workers that can take a prompt.

Adapters start with HOME and PATH (needed by native executables and their logins), then
those references, with protected server values applied last. They never copy the daemon's
whole environment, so no inherited `TT_ROOM`, API key or harness identity marker reaches the
worker. Claude also receives the local username for its subscription login. Hooks stay under the
harness's own trust rules.

`add` saves the caller's PATH for the worker unless you pass `--env PATH` or
`--env PATH=literal:…`. On macOS, `install` also saves the caller's PATH for the user
service. If the executable still can't be found, `status` and chat `/who` name the
setting to use. Pass `--env CODEX_EXECUTABLE=literal:/absolute/path/to/codex` or
`--env CLAUDE_EXECUTABLE=literal:/absolute/path/to/claude` when adding the worker.
For Codex, use the native binary rather than a version-manager shim. To repair an
existing worker with no PATH override, reinstall the service from a terminal where
the executable is discoverable and then resume the worker. A worker with a saved
PATH needs to be re-added with the corrected setting.

**Subscriptions only, checked before any input.** A worker must show a supported subscription
login before it can take a prompt. An unsigned-in Claude worker is held as `auth_required`.
A Codex worker without a login waits in `auth_required` and rechecks the login before accepting
input. Unsupported auth modes are held as `wrong_auth_mode`. An unreadable Claude auth status
also produces `wrong_auth_mode`. The server leaves the worker's credentials in place.
- Claude: before the worker's process starts, `claude auth status --json` runs with the same
  executable, environment and directory. Only `loggedIn` with `authMethod` `claude.ai` (or a
  `claude setup-token` subscription token, `oauth_token`) and `apiProvider` `firstParty` passes;
  an API key, an `apiKeyHelper`, Bedrock, Vertex or any other provider doesn't. Only the verdict
  is kept, never the identity. Each turn's `init` is checked again (`apiKeySource` must be `none`).
- Codex: `account/read` at start must report a `chatgpt` account. An API key, another provider
  that needs no OpenAI login, or an unknown account type is refused. No login at all waits as
  `auth_required` for one. The login is read again after a reload, and when an auth error
  appears.

### Codex

For each new managed Codex chat the server requests the worker ID as its title
(or the keeper alias for a keeper) before sending the first prompt. Resuming
a session preserves its existing name, including an empty name. A rejected
or timed-out title request leaves the worker usable. For isolated app-server
probes, set a descriptive `Shrooms test · <purpose>` name on the fresh test
thread before any prompt and check it with `thread/read`.

The POSIX adapter owns a native `codex app-server --listen stdio://` process group. It resolves
an official npm wrapper to its native binary rather than recording the wrapper's PID. For a
version-manager or launchd environment with a minimal PATH, use explicit non-secret `PATH` and
`CODEX_EXECUTABLE` environment references; the latter names the absolute native executable.

It runs in your own CODEX_HOME (`CODEX_HOME`, else `~/.codex`), with your config and your
ChatGPT subscription login, unless the spec names another with `--env CODEX_HOME=literal:…`.
Nothing is created or copied there. Missing authentication is visible as `auth_required`, and the
non-model probe detects a later login. Whether several app-server processes share one home's
login refresh safely hasn't been shown, so treat a shared home as an acceptance check.
Workspace-write adds only the configured Talking Stick data directory to the native writable
roots and keeps network access disabled. Use workspace-write for workers that need to update
room metadata. Returned sandbox and approval settings are checked before any prompt.

After registration the server journals one enrolment prompt per native session: read the
skill, join the room, and wait without claiming work. It is not a keepalive. Resuming the same
session repeats it only when that session is not in the room and its earlier enrolment turn has
ended. A failed or interrupted enrolment is held as `bootstrap_failed`;
a fresh restart creates a new conversation rather than replaying uncertain input. The enrolment
reservation and input journal commit atomically, including before any possible pipe write.

Input uses turn/start while idle and exact-turn turn/steer while busy. Command and file-change
approval requests are denied at once with `decline`, which refuses that action and lets the turn
continue (`cancel` would also interrupt). Unsupported tool-input, permission and plugin requests
are refused and audited, without leaving a synthetic input wait after the refusal.
Output is drained with bounded frames and queues; raw provider diagnostics are not logged.
When sandboxed `ps` cannot read a process start time, the server writes private process
evidence before the handshake. The CLI fills only the missing start time of its already selected
PID, with matching endpoint and delivery-token hash. A stale or mismatched file leaves it unknown;
the file is removed on exit when possible, and a stale file cannot match a later generation's credential. This does not select a new PID or renew a room lease.
The same file names the worker's own conversation. It is pending from spawn until `thread/start`
or `thread/resume` confirms the thread, which happens before any prompt. Codex runs other threads
in the same app-server (memory consolidation, summaries, sub-agents), and they inherit the
worker's environment. `tt` refuses every conversation but the bound one with `not_worker_session`:
it cannot join, wait, take the stick or send room messages, and it needs no stick to edit its
own files. The check applies to identities `tt` detects from the harness; an explicit `--agent`
or `TT_HARNESS_AGENT_ID` override is not checked. Evidence from an earlier server names no
conversation and is not checked. As a backstop for every harness, the service refuses a second
conversation in a process whose member already has a server endpoint, and gives a worker
generation's server endpoint to only one conversation, even when two joined before either
registered.
Native history remains in CODEX_HOME. Missing resume history holds the worker; no replacement
conversation is started implicitly. An idle thread that reports `notLoaded` or `thread/closed`
is resumed by exact ID in the same owned process during a non-model probe, with the same verified
permissions and no new prompt. A failed reload holds `resume_failed`; an unconfirmed active turn
or pending approval is held rather than resumed or replayed. Managed process groups on Windows
are not implemented yet.

Example setup from your own terminal (replace the paths):

```sh
# Uses your own Codex login: run `codex login` once if you haven't.
tt server add coder --harness codex --cwd /absolute/repository \
  --sandbox workspace-write --approval on-request \
  --env CODEX_EXECUTABLE=literal:/absolute/native/codex \
  --env PATH=literal:/absolute/tt-bin:/usr/bin:/bin:/usr/sbin:/sbin
tt server run
# Or preview and install the macOS user service explicitly:
tt server install --print
tt server install
```

The PATH must include `tt` and any tools the worker needs. A Node-linked development install
also needs Node; a standalone tt binary does not. No shell profile is sourced by launchd.

### Antigravity

Install Antigravity CLI 1.5.0 or newer and sign in with your Google account in `agy`.
Run `tt install agy` for the skill and hooks. Add a worker with:

```sh
tt server add agy-worker --harness agy --cwd "$PWD"
```

It starts with `--dangerously-skip-permissions`, so Antigravity approves its own tool use.

The server starts `agy acp --stdio`, prompts a local conversation, and resumes that
same conversation on restart. The worker appears in `tt chat` under `/who` and in `/rooms`.
If `agy` is outside the service's PATH, add the worker with
`--env AGY_EXECUTABLE=literal:/absolute/path/to/agy`.

With `--restricted`, Antigravity's own permission rules apply. Add a `command(tt)` allow rule
in Antigravity's CLI settings so the worker can join, read room instructions, and
reply. Allow reads of the bundled `rooms/SKILL.md` if Antigravity asks for them.
The server declines any remaining prompt. Use
`tt server approvals` to see what was declined.

The worker uses your cached Google login. API-key or Google Cloud provider
settings are refused. See [Antigravity ACP](https://antigravity.google/docs/cli/acp)
and [Antigravity permissions](https://antigravity.google/docs/permissions?tab=cli).

### Grok

Sign in once with `grok login`, then run `tt install grok` for the skill and hooks.
Add a worker with:

```sh
tt server add grok-worker --harness grok --cwd "$PWD"
```

The worker starts `grok agent --no-leader stdio`, using your local Grok configuration
and cached login in `GROK_HOME` (default `~/.grok`). Keep `grok` on the service's
PATH, or use `--env GROK_EXECUTABLE=literal:/absolute/path/to/grok`. Configure the
model and permission rules in Grok's settings. The worker must be able to read
the bundled `rooms` skill and run `tt` to join and reply.

The worker starts a turn when room work arrives, resumes its own conversation on
restart, and supports cancellation of an active turn. A refused resume holds the
worker as `resume_failed`. `tt server restart grok-worker --fresh` opens a new
conversation. A missing login holds it as `auth_required`.

A new Grok worker starts with `--always-approve`, so Grok approves its own tool use. With
`--restricted`, Grok runs the tools its own settings allow. The server declines native
permission requests and records that a request was refused. Grok's approval capability remains
off until the permission callback is verified with a live Grok session that asks.
See [Grok headless mode](https://docs.x.ai/build/cli/headless-scripting).

## State

### Where it lives

Server-owned durable state lives in a root, `<state>`, outside the tt data directory. That root
holds the database, the owner lock, logs and process evidence. A `control.token` left by an
earlier version is removed when the daemon starts.
- **Location:** `~/Library/Application Support/talking-stick/server/<id>` on macOS, and
  `$XDG_STATE_HOME/talking-stick/server/<id>` elsewhere, falling back to `~/.local/state`. An
  absolute `TT_SERVER_STATE_DIR` overrides the base, which tests use.
- **Identity:** `<id>` is the first 16 hex characters of the SHA-256 of the canonical data
  directory. Canonical means its nearest existing ancestor resolved through symlinks, plus the
  rest of the path. So aliases share one root, and one root never serves another directory:
  `root.json` records the data directory, and a mismatch is refused.
- **Intake socket:** the daemon binds its UNIX socket outside `HOME` so long user home directories
  never hit the OS `sun_path` limit (104 bytes on macOS, 108 on Linux). On Linux it prefers a
  private `0700` `$XDG_RUNTIME_DIR/tt-srv`, falling back to `/tmp/tt-srv-<uid>`; on macOS it uses
  `/private/tmp/tt-srv-<uid>`. If that directory is untrusted or owned by another user, the daemon
  falls back to a fresh private `mkdtemp` directory under `/tmp`, then to `<state>/intake.sock` if
  it fits. An absolute `TT_SERVER_SOCKET_DIR` overrides the socket directory with no silent
  fallback and is checked against the OS socket-path limit. Each listener binds under a short
  private name, applies `0600`, and atomically renames onto `<socket-id>.sock`. The live socket
  path is recorded in `owner.lock` (`socket_path`) and surfaced by `tt server status`; readers use
  `owner.lock` alone (falling back to `<state>/intake.sock` only for a live pre-0.45 owner lock
  without `socket_path`). On each 30 s tick the daemon refreshes timestamps and, if the socket was
  reaped, rebinds the same path and flushes stranded server wakes.
- **Reading creates nothing:** `status`, `approvals` and `logs` answer empty when there is no
  state. Only a writing command (`add`, `run` and the like) initializes a root.
- **One owner per data directory:** initializing or migrating writes `<data>/server.root.json`,
  naming the root. With another base or HOME, every command refuses and names the
  `TT_SERVER_STATE_DIR` that finds it, rather than starting a second, empty server. This
  guards against a changed environment, not a worker: the data directory is worker-writable.
- **launchd:** `install` writes the installed root's base into the agent's
  `TT_SERVER_STATE_DIR` (and `TT_SERVER_SOCKET_DIR` when explicitly set), so the daemon launchd
  starts resolves that same root and socket directory.

### Upgrade the installed worker service

`rooms update` switches an existing macOS user agent to `com.talking-stick.server`.
A source build also checks on its first room command. `rooms server install --print`
previews the cutover, and `rooms server install` retries it. A service that was
unloaded stays unloaded during the automatic upgrade. The upgrade checks that its
previous daemon and worker processes have exited before copying the complete SQLite
database, including the WAL, to the new state root. The new job keeps the old
job's search path. Worker records, sessions, held reasons and stopped state carry over.

Old server-owned files remain available for recovery. Existing native worker files
stay at the same absolute paths because harness session indexes can refer to those
paths. The renamed server owns the new database, lock, logs and socket. Do not
remove the old root while the new root still references native worker files in it.

The cutover records whether the previous job was loaded before unloading it. If a
bootstrap failure occurs before the new room schema is opened, the installer
restores the previous state and reloads the previous job if it was running. Once
the renamed service opens the new room schema, recovery continues forward with
the new service. Retrying reuses the staged state and an already loaded new job.

On Linux, stop a manually launched daemon before upgrading. The next room command
moves its stored worker state. Start the replacement with `rooms server run` as
you would for a fresh install.

Before applying room schema migrations 47 and 48, Shrooms writes a checked
SQLite snapshot to `rooms.before-keeper-server.sqlite` beside `rooms.sqlite`.
The snapshot includes committed WAL records and is written before the old tables
and event fields change. To inspect it with the previous build, copy the snapshot
to `rooms.sqlite` in a fresh data directory, point `TALKING_STICK_DATA_DIR`
there, and run the previous build in the room folder. Keep the live database in
place. Restoring the snapshot over a live profile would discard later writes.

Reopen existing chat consoles and restart parked `tt wait` calls with the new
build. A pre-rename client with designated keeper support can exit when it reads
an old table or flushes wakes, even after printing its wait result. The previous
lease guardian's heartbeat was tested across the rename. It can renew its lease
and the new CLI can release that lease normally.

### Builds in a checkout

On macOS and Linux, `npm run build` puts each build in `.builds/<id>`, with the
themes it was built with, and checks that it starts. Only then does it point
`dist` at the new build, in one step. `dist/cli.js` works throughout, and a build
that fails or is interrupted leaves the current one in place. A server, portal
or chat that is already running keeps its own build until it restarts.

`npm run build -- --rollback` goes back to the build used before this one, and
`--rollback <id>` to a named one. A wrong id lists those kept: the newest ten,
the previous one and any a running process still uses. Restart the server and
portal afterwards. Only the build moves back, not the source, `node_modules` or
the databases. Changes a newer build made to a database stay, and an older build
does not check for them.

The first build in an existing checkout replaces its `dist` folder with the link,
in two quick renames. After that there is no gap. If that step is killed halfway,
the next build or `--rollback` puts the old folder back first. A build also stops,
and changes nothing, when source or theme files change while it runs. Changing dependencies with
`npm install` still changes them in place, for running processes too.

### Source checkout cutover

Use a terminal independent of the installed worker service. An old managed
worker is refused if it tries to upgrade its own service.

1. Build the target commit in a separate checkout with the Node version matching
   its SQLite addon. From the operator terminal run that build's
   `tt server install --print` against the intended data directory. Verify
   the old label and PID, live and unverified process counts, old and new
   state paths, retired plist path, and room backup location.
2. After the operator approves the preview, coordinate a pause in launches and
   hold the room's turn for the shared checkout change. Fast-forward the shared
   checkout and rebuild it. The build retains the previous `dist` at
   `.dist-before-server` for a pre-schema bootstrap rollback.
3. From the same independent terminal run the shared checkout's
   `tt server install` immediately. Keep other hosts and old consoles from
   invoking the rebuilt CLI until the switch is underway. The first new room
   command can otherwise initiate the cutover itself.
4. Compare the old and new jobs and the worker roster. Verify the old label
   is absent, the new label and owner are active, held and stopped workers
   kept their state, and a keeper can resolve a test blocker. Reopen chat and
   parked waits using the rebuilt CLI.

### Migration from the old layout

Older versions kept `<data>/supervisor.sqlite` (with `-wal` and `-shm`) beside the data, and
`<data>/supervisor/` for homes, evidence, logs, sockets and a token. While that database, or
`workers/` or `logs/` under that directory, exists,
every command except `migrate` and `uninstall` refuses and names `tt server migrate`. That
includes reads, so nothing creates a new empty root that would hide the old state.

`tt server migrate` refuses while the launchd agent is installed, because
launchd would restart a daemon on the old paths, and it takes both the old and the new owner
locks. Every attempt, a rerun after a crash included, refuses and moves nothing in two cases:
- Any recorded generation hasn't ended and its exact process is alive or unknown. A start intent
  with no pid or start time counts as unknown. A dead server doesn't prove its children are
  dead, and a copy taken while one writes would lose what comes after. Stop it under the old
  server; migration never kills or adopts one.
- A worker's native home (`workers/<worker>/codex` or `grok`) holds anything. A native session
  index may record absolute paths that a move would break, and relocating one is unproven.

Then it:
1. Copies the database as one consistent snapshot with `VACUUM INTO`, which includes rows still
   in the WAL. It runs SQLite's integrity check and compares every table's row count with the old
   database.
2. Copies `workers/` and `logs/` with their modes and timestamps, skipping sockets. The next
   daemon initializes its own sockets and locks.
3. Commits by writing `root.json`.
4. Moves the old files into `<data>/server-legacy-<time>/`, keeping them rather than
   deleting them, and writes the owner marker with where they went. The old
   directory keeps only its held owner lock until then, so no older server can start while
   its files move.

A journal in the root says a migration is in progress. It is trusted only if it names this root's
id, this data directory and a `server-legacy-<time>` path inside it, and if any `root.json`
beside it was written by a migration. Whether the migration committed is `root.json`'s alone to
say: it is the single commit point, so no second write can disagree with it. Right after the
commit, and before any old file moves, the owner marker names the new root, so at every step
another base finds either the old state or the marker, never an empty data directory.
- **Interrupted before the commit:** a rerun discards that journal's own partial copy and starts
  over from the untouched old state.
- **Interrupted after the commit:** a rerun only finishes the moves. Tests crash it after each
  durable step and rerun it.
- **Never deleted or merged:** a root holding anything without a `root.json` or a valid journal
  is someone's state. Every command refuses it, and nothing is deleted. The same goes for state in
  both places. Either way, a human moves one aside. There is no reverse migration.

### The database

`<state>/server.sqlite` (mode 0600) has its own migrations:

- `workers`: the spec, desired state (`running`, `paused`, `stopped`), `desired_version`, a hold
  reason, the next allowed start, a one-shot fresh-start flag, and `hold_boot_count`, the server
  startups the worker has stayed held across (migration 6; a trigger resets it when the hold clears).
- `generations`: one row per started process, with its exact pid, start time, process group,
  native session id and observed state. The states are:
  - `starting`, `idle`, `busy`;
  - `awaiting_approval` (from an earlier version), `awaiting_input`;
  - `disconnected`, `unknown`, `auth_required`, `wrong_auth_mode`;
  - `dead`.

  Model activity is kept here as `last_model_activity_at`, and never written to the room.
- `inputs`: every input, journalled before it is written and marked `dispatching` before the
  write is attempted. Inputs only move forward, through `written`, `queued`, `accepted` and
  `completed`, the last with the turn's outcome (`success`, `error` or `interrupted`).
  - `completed`, `rejected` and `uncertain` are final. A late `uncertain` or `rejected` result
    from `submit` can't undo a turn the worker reported starting.
  - When a generation ends, anything dispatched but not completed is uncertain, including an
    accepted turn whose completion is unknown. Only input never dispatched is rejected.
  - Input text is not stored.
- `approvals`: every permission request a worker made, and its denial. Each occurrence has its
  own `approval_id`.
  - A denial that can't be delivered, or isn't within 10 seconds, holds the worker
    `deny_undelivered` and stops it, since it may still be waiting on the prompt. Its turn is
    left uncertain and nothing is resent. A second request under an id whose denial is still on
    its way is a protocol error, and holds the worker.
  - Codex receives Decline when offered (or when no choices were supplied). If Cancel is the
    only offered refusal, the server sends it to request cancellation of the turn without
    stopping the worker. Successful refusals appear in the room log and in `tt chat`, without
    posting the command or waking the worker. A later ordinary room wake can carry the notice.
  - Each keeps the whole native request as `detail`, with its SHA-256, beside a one-line summary.
    The detail is indented JSON. Every control, format (bidi marks and overrides included),
    separator and default-ignorable character is escaped, in the detail, the summary and the tool
    name alike, and the daemon escapes them again when it records a request. A request over
    128 KiB is refused natively without a row.
  - A native id may repeat across processes, like Codex's `0`, or within one generation once its
    earlier request settled. Each repeat is a new request.
  - The denial and the delivery of its answer are recorded separately, so a failed pipe write
    leaves the request denied and `answer_status` failed.
- `bootstrap_sessions`: the one enrolment input reserved per worker/native session, linked atomically
  to its journal row. Error, interruption or process death before successful completion holds
  `bootstrap_failed`, including after a daemon restart; it never causes automatic replay.
  A later generation that resumes the same session and is not in the room is given a new
  enrolment prompt. The same generation is not. The reserved row then points at the new
  prompt. A session that is still in the room is not prompted again.
- `crashes`, and an `audit` log of every operator action and denial.

History is bounded by count, never by age. Once after startup and then about hourly, the daemon
keeps, per worker, every generation that has not ended and its newest 20 ended generations, and
deletes older ended generations with their inputs and requests. A request among the 20 newest that
`tt server approvals` lists stays, and so does an enrolment, with its input, while a kept
generation can still resume its session. Each worker keeps its newest 5 crashes, which is all the
crash-loop window reads. The audit log keeps its newest 5,000 rows plus, whatever their age, each
worker's latest pane-handoff step and the membership stop of its latest generation. The deleted
uncertain inputs and denied requests no longer count in `tt server status`. Each batch is at most
500 rows per table in its own short transaction and records one `history_pruned` audit row; the
newest 20 of those are kept apart from the 5,000.

Server migration 3 only adds the enrolment table; it does not change the room schema.
For rollback, stop the preview daemon first. Older builds leave the extra table and native
histories intact but cannot run this new adapter. Preserve CODEX_HOME when retaining a session.

## The reconcile loop

`src/server/daemon.ts`:

- **One owner** per data directory: a lock file names the owner's exact process, and is taken
  over only once that process is gone. A daemon that can't read its own start time won't take
  ownership, and a recorded owner with no start time is never read as gone. Reapers are serialized by a guard directory, so two
  contenders never both take a dead owner's lock.
- **Startup reconciliation** is mandatory: the first tick refuses to run before it.
  - A recorded generation whose exact process is alive, or can't be read, holds its worker
    (`prior_generation_alive`, `prior_generation_unknown`). Later ticks recheck it and end the
    prior generation once the exact process is proven gone. The worker can then start through
    the normal queue if it is still desired-running and has no other hold. On macOS and Linux each generation
    also records the host boot it started in. After a reboot nothing from an earlier boot can still
    run, so the server ends that generation (`host_rebooted`) and resumes the saved conversation, even
    when the interrupted start never recorded a process.
  - Until a worker that should run is live again, `tt server status --json` and the portal snapshot give it a
    `recovery` record, read from the server's own state: `phase` (`queued`, `starting`, `retrying` or
    `blocked`), `since`, `next_at`, `ahead` (starts before it), `conversation` (`same`, `new` or `none`),
    `cause` and `action`. It is null once the worker is live, and for a stopped or paused worker.
  - When several workers are due together, keepers start first, then workers with unread room messages,
    then the rest by id. A worker that fails to start waits out its own retry while the others go on.
  - A start intent with no recorded child stays held because the server cannot prove it exited.
    A resume or restart request cannot bypass that check.
  - The server never runs a second copy of a worker, or adopts a process it didn't record.
- **The tick** (every 30 s) compares desired and observed state. It starts, stops and probes.
  - A quiet boot starts at most two desired-running workers at once. After that, each tick
    starts one, including when a slow tick left several already due. The next waits three seconds
    after that start, even if its earlier deadline was only a moment away, and the daemon wakes
    for that wait instead of leaving it until the next 30 s tick.
    A held or stopped worker stays that way. A worker whose folder is missing is held as
    `folder_missing` and the record is kept. Its process stops unless that signal would hit a
    process group another desired-running checkout still shares. It is not started again until
    the folder is back.
  - Workers are reconciled independently, and each may hold up a tick for at most 15 s, so a hung
    handshake freezes no other worker.
  - An unknown probe is recorded as `unknown`, and the worker's reported state comes back once it
    reads alive.
  - Probes never prompt or write room presence. One initial, journalled enrolment prompt is the
    explicit exception when a new native session is ready; no model prompt is used as a heartbeat.
- **Restarts** back off from 5 s to 5 min. Five crashes in 15 minutes hold the worker
  (`crash_loop`). A restart resumes the recorded native session. If the adapter can't resume, or
  the resume fails, the worker is held (`resume_failed`) instead of starting a new conversation.
  Each start intent records the session it means to resume, so a retry after a failed attempt
  still resumes the original conversation. A configured `resume_session_id` seeds only the first
  start; after that the latest generation decides.
  An operator's restart stops the running generation and resumes its session. Only a fresh
  restart begins a new conversation.
- **Held-worker notices.** After each tick, in its own error boundary, the daemon announces
  every desired-running held worker once per (worker, generation, hold reason). Generation 0
  stands for a worker that never started one. It records a `worker_held` event in the room the
  worker's folder belongs to (the room `tt join` there would use; a missing folder still matches
  its own room). The event names the worker, folder, hold reason and the one repair command, for
  example `Server worker api-claude is held (bootstrap_failed, generation 3) in /work/api. Next:
  tt server restart api-claude --fresh`. That room's designated keeper receives it through the
  usual keeper delivery. The reservation in `keeper_worker_notices`, the room event and the
  keeper delivery are committed in one transaction. A busy room database leaves nothing and the
  next tick tries again. While the worker stays held, a keeper delivery that definitely never
  left (the keeper's process could not be verified, or the connection failed before any write)
  is tried again after five minutes with the same event; one that was refused or may have
  arrived is not. Later ticks, a daemon restart, or the same hold clearing and coming
  back do not repeat it. A different hold reason or a new generation that is held again is
  announced. A worker held as `prior_generation_alive` is left out: that hold follows every
  restart and clears by itself once the old process exits. A room with no keeper still gets the event in its history and `tt chat`. A folder
  that no room covers yet is announced once a room exists for it. On the first tick after an
  upgrade, workers that were already held are each announced once.
- **Post-boot summary.** After a server start, held-worker notices wait until boot has settled:
  the first tick has checked every folder, and each worker that should run is running or held
  (boot starts are paced one at a time, so a worker still waiting its turn is not yet a hold).
  The summary goes after at most five minutes even if starts are still pending. Then each
  designated keeper gets one summary per server startup of every held worker in its rooms,
  including holds already announced one by one before the restart: the room, the hold, whether
  the folder is gone or the worker is stale, and the operator's choices. Missing folders and
  other stale workers are listed first, then by room and worker. Whole entries are listed up to
  16 KiB of UTF-8 (the native envelope allows 24 KiB); the rest are counted in a closing line,
  `... and N more held workers. Run tt server status for the full list.`
  - Nothing of the summary is written to a room's history. A hold not announced before gets
    only its own `worker_held` event in its own room, and is reserved in
    `keeper_worker_notices` with `digest_seq` pointing at the summary, so later ticks do not
    announce it again one by one. Earlier per-worker deliveries are left as they were.
  - A keeper with exactly one hold, new at this startup, gets that hold's ordinary notice.
    Otherwise the summary is a keeper delivery of its own: a negative `event_seq` that no room
    event has, its text in `digest_body`, and `digest_boot` naming the startup. A unique index on
    `(inbox_id, digest_boot)` allows one per keeper per startup, so a retry or a later tick adds
    nothing and the next startup sends a new one. The envelope header reads
    `[talking-stick] held workers across your rooms · server summary · ack: tt ack <token>`;
    each listed worker names its own room. The row is kept against the first of the keeper's
    covered rooms.
  - It is a keeper delivery like any other: when the keeper is unreachable it is recorded as
    definitely unsent, tried again after five minutes during the same startup, delivered once
    when the keeper reattaches in place, and acknowledged with `tt ack` once.
  - One rule decides whether a summary may be sent, checked when a delivery is claimed, again
    just before it is written, and in every retry and re-arm: (1) it belongs to the current
    server startup, recorded in the room database (`keeper_digest_epoch`) by the server before
    it sends any notice, and (2) every room in its coverage record (`keeper_digest_rooms`,
    written with the summary and never changed) still exists and still names its keeper. A
    summary with no coverage record is never sent. Nothing else about the row can make it
    sendable, so a summary from an earlier startup, even one still being sent when the server
    restarts, never reaches the keeper; the new startup's summary covers the same holds.
    Earlier unsent summaries are also marked `superseded` for anyone reading the table. Sent
    and acknowledged summaries, and their tokens, are left alone.
  - If a room that an unsent summary covers is reassigned, loses its keeper, or is deleted,
    the summary is marked `digest_invalid`. The holds it was first to announce then get an
    ordinary notice, on their existing room event, for each room's current keeper; nothing
    new is written to a room, and holds announced before the restart are not announced again.
    Holds are released only when that same step moves a summary of the current startup that
    definitely never left (pending, or failed before any write) to `digest_invalid`; a summary
    that was sent, may have been sent, is being sent, or belongs to an earlier startup releases
    nothing, so no hold is announced twice. Deleting a room removes the coverage record of every
    summary that covers it, in the same transaction, so none of them can be sent again and no
    record names a deleted room. A summary being sent at that moment is stopped by the pre-write
    check; if it settles as not written, the next notice pass voids it and releases its holds.
    A keeper never hears about a room it no longer keeps.
  - If the keeper is unregistered, its summaries and their coverage go with it; the holds stay
    recorded in their rooms and are not announced again.
  - Holds in a room without a keeper, or in no room, take the per-worker path above. A hold
    that happens later gets its own notice as before.
- **When a generation ends**, its written inputs become `uncertain`, any request still pending
  expires, and nothing carries over to the next generation. A new generation never inherits a writer
  lease: tt's own lease and guardian rules apply to each worker like any member.
- **Fencing:** every control change increments `desired_version`. A start that completes after a
  newer pause or stop stops the process it spawned.
- **Human override** always wins: `pause` and `stop` tear down the process group. They also
  refuse new input at once, before the next tick. A stop that fails is audited and retried, and
  never crashes the loop.

## Permission requests

Nobody sits at a headless worker's keyboard, so new workers approve their own tool use by
default. For a restricted worker, each harness's own settings decide what it may do without
asking: your Claude settings and project allow rules, the Codex sandbox and approval policy, and
Grok's and Antigravity's own permission rules. Anything that still asks is denied at once, so a
worker never waits on a prompt:

- The request is recorded in full (`tt server approvals`, and `approvals show <id>` for the
  whole request), denied, and audited as `approval_denied`.
- Claude's worker gets a deny with a note saying nobody can approve prompts here, and to work
  within what its settings allow or ask the operator through the room. Codex gets `decline`.
- The denial is visible: `tt server status` counts each worker's denied requests.

There is no approve, deny, interrupt or reconcile command and no control socket. Earlier versions
locked these behind a human gate that was never accepted; they were removed rather than kept
locked. To let a restricted worker do more, allow it in that harness's own settings, as you
would for a terminal session, or add it again without `--restricted`.

Plugin installs are never a direct command, and there are no permission self-grants.

## Room bridge

### Delivery

Managed workers get a dedicated native wake transport, `server`. The daemon listens on its
private intake socket (`0600`, recorded in `owner.lock`), and each generation gets a random
delivery token that the daemon stores hashed. A managed worker registers only that endpoint, never
`codex_queue` or `claude_inbox`, so nothing points the default Codex daemon at an owned server.

tt's existing wake policy decides when to deliver: directed messages, operator room messages
and handoffs. Never peer broadcasts or ticks. The daemon answers:

- `queued` (received, not turn-started), only after durably journalling the intake under the
  batch token;
- `failed`, for an unknown worker, a stale generation, a bad token, or a worker that can't take a
  prompt;
- `ambiguous`, if the socket breaks after the write.

It then submits the input as above. The model acknowledges with the envelope's `tt ack <token>`,
as with Claude's inbox, so the original batch token and event ids are preserved.

### Before-write fence

Before the daemon writes a managed envelope to a worker's pipe, it calls a scoped room
operation, `fenceManagedDelivery`. That operation checks the agent, session, the server
endpoint of that exact generation, and the hashed delivery token. It then marks the original tt
batch `managed_writing`, committed before the write, and `managed_written` after it.

Both modes join tt's existing steering fences. After the writing fence is recorded, the batch
stays fenced until the worker acknowledges the original token with `tt ack`. A new endpoint
registration or generation does not re-offer that batch as fresh text.

Fencing for writing also refuses a batch any of whose events is gone, already read, or held by
another managed batch, since its text would repeat that event. The batch is released unwritten,
and tt builds a new envelope from what remains unread. A crash between fence and write is held for
that decision. Intake that was journalled but never
fenced may be re-offered by tt: when the next generation registers its endpoint, tt wakes it for
unread work outside every fenced batch.

The daemon writes one worker's envelopes in order: it starts a turn when the worker is idle,
steers when a Codex worker is busy, and otherwise waits for the turn to end. An envelope whose
writing fence is refused is rejected without being written. Envelope text is kept only in memory.

Events in a fenced batch are left out of every later envelope, from a wake, a Codex or Grok
hook, or an interrupt, and a member whose only pending work is fenced isn't woken at all. A member with a server endpoint has no other native
endpoint: registering the server removes them, and registering another is refused. Its active
delivery hooks (Codex's UserPromptSubmit and Stop, Grok's tool hooks) return no envelopes, so
no room work bypasses the server's journal. Lifecycle hooks are unaffected, and unsupervised
sessions behave as before.

The delivery token only fences and clears its own generation's batches. It grants nothing else.

### Recovery of owned workers

The tick reads room state, read-only, for each owned worker's agent and session. When an owned
worker's native session is a lost member (see the reference's session lifecycle), the server
performs the explicit recovery join:

- it presents the worker's own recovery credential, kept in that worker's private data;
- it proves the worker's exact process identity;
- it then re-registers the endpoint.

A resumed generation of a session also re-binds memberships still bound to an earlier generation:
- A present membership moves to the new process only with the session's own credential, in one
  room transaction (`rebindSupervisedMember`). The membership must still be exactly the one the
  server read, and one removed meanwhile is never recreated. Only a replaced process's stick or
  reservation is released (`release`, reason `process_replaced`), never moved. The same process
  whose endpoint was lost keeps its turn.
- A membership lost before the crash is recovered through the room's rules. The server first
  records the session start it observed through the protocol on that exact process.

Recovery necessarily records presence through that join, but it renews no lease, sends no prompt
and fabricates no model activity. It stops at `member_revoked`, and never acts for a session it
didn't start.

The daemon starts a turn only for an idle worker. It steers only a Codex turn it knows is running.

## Commands

`tt server` (usage in `tt help`) works on the data directory's server.

`run` starts the daemon in the foreground:
- It takes the owner lock and reconciles, then ticks every 30 s.
- It opens one intake socket in its private socket directory (recorded in `owner.lock`), which
  takes tt deliveries only.
- It writes its own log, `logs/daemon.log`, appending by path so rotation at 5 MB (three older
  files kept) takes effect at once.
- On SIGTERM the daemon closes worker stdin and stops its owned process groups. If a group
  signal is refused, the daemon waits for the group to exit after stdin closes and records
  the refused signal if the group stays alive. Worker exits during daemon shutdown add no crash
  backoff. Starts still in their handshake are cancelled. A failure after taking ownership
  closes what was opened and releases the lock.

`install` and `uninstall` add and remove a macOS user agent that keeps `run` going, with a 077
umask. `tt up --headless` installs the same agent when no server is running (see
[Start a headless room](#start-a-headless-room)). Crash output that escapes the daemon goes to `logs/launchd.log`. The daemon rotates this
log on startup once it reaches 5 MB. The agent runs `node <package>/dist/cli.js server run` under Node, or an installed
release's `<install-dir>/current/tt server run`, which follows `rooms update`.

`add <worker> --harness … --cwd …`:
- New workers auto-approve tools; `--restricted` keeps the harness's own rules. Codex also takes
  `--sandbox` with `--approval`. Claude takes `--permission-mode default|plan|bypassPermissions`,
  and Grok and Antigravity take `--permission-mode default|bypassPermissions`.
- `--env NAME` passes the daemon's value through; `NAME=literal:VALUE` is for non-secret values.
  A model API key or provider override is refused (see "Permissions and environment").
- There's no `--resume`: nothing here can prove an existing session isn't running elsewhere, so a
  worker resumes only sessions it started itself.

`run`, `add`, `pause`, `resume`, `stop`, `restart [--fresh]`, `remove` (only when
stopped), `install`, `uninstall`, and `migrate` work from a terminal or a harness with
the required OS access. Mutations are audited under the caller's detected identity and
refuse `--agent`. Use `status`, `approvals`, and `logs` to inspect the server.
`approve`, `deny`, `interrupt`, and `reconcile` were removed.

Managed workers for Claude, Codex, Grok, and Antigravity are available on macOS and Linux.

### Claude workers

- **How it runs:** a Claude worker runs `claude -p` in stream-json mode with the stdio
  permission tool and your own settings, MCP servers and login (`--setting-sources
  user,project,local`).
- **Session id:** a fresh conversation gets its session id up front (`--session-id`), so the
  server knows it before the first turn; a restart resumes it with `--resume`.
- **Turns:** a turn starts at the worker's first output after a prompt and ends at its `result`.
  Claude takes no input mid-turn, so the server never steers it and waits for the turn to
  end. A prompt whose write may have reached Claude keeps the turn until that result or the
  process's exit, so no second prompt can take its output.
- **Session check:** each turn's `init` and `result` name the session. One naming any other
  session is a protocol error: the server holds the worker and stops it, and the running input
  stays unconfirmed.
- **Liveness:** the stream has no cheap ping, so liveness is the exact process.
- **Permissions:** a new Claude worker runs in `bypassPermissions`. In a restricted worker, a
  tool call your settings don't already allow is denied at once (see "Permission requests"), so
  it can do what your user and project settings allow without asking. For room work, that's at least `Bash(tt:*)` and reading the rooms skill,
  `Read(//<skill dir>/**)`. Claude's rules spell an absolute path with a leading `//`.

## What the server does not prove

A managed worker's wake and recovery are proven for processes the server owns. They don't
show that an existing terminal session whose native conversation was unloaded gets woken
hands-free. That gap, from the membership recovery work, stays open, and neither the overnight
incident nor existing sessions are claimed solved by headless-worker tests.

For an external Codex keeper, notices and replies to its bound requests first try
the exact active turn with `turn/steer`. See [keeper catch-up](reference.md) for Desktop
sessions that the daemon cannot reach. On a definite non-send, the standard queue path
applies. Talking Stick queues the envelope once, then starts that stored queue
item only when a read of the exact thread says it is loaded and no turn is running. Both steps
use the same configured daemon socket. An unavailable or `notLoaded` thread remains `queued`,
not `woken`; neither process liveness nor queue acceptance proves model awareness.

The [App Server protocol](https://learn.chatgpt.com/docs/app-server) distinguishes a read-only
`thread/read` from `thread/resume`, which loads a saved thread and subscribes the requesting
client. The installed 0.163.0 schema exposes no resume or frontend-ownership option on
`thread/queue/add` or `thread/queue/start`. A local authenticated client can resume a saved
thread, but these interfaces alone do not establish that its existing TUI has reattached or
that the original approval and hook routes are still owned. Talking Stick therefore does not
resume or adopt an unsupervised session during delivery. A durable, session-owned reconnect
contract is still needed before claiming hands-free recovery of that case. No live session
was adopted or interrupted to test this boundary.

## Slices

| Slice | Owner | Contents | State |
| --- | --- | --- | --- |
| S2a1 | Claude | adapter types, state, reconcile loop, owner lock, FakeAdapter tests | merged (#203) |
| S2a2a | Claude | room side: the `server` transport, `fenceManagedDelivery`, the managed fence modes, `reconcileManagedDelivery` | merged (#204) |
| S2a2b | Claude | server side: the intake socket, fence-before-write, recovery of owned workers, end-to-end crash tests over both databases | merged (#206) |
| S2a3 | Claude | `tt server` commands, launchd install/uninstall, logs | merged (#207) |
| S2b | Claude | Claude stream-json adapter | merged (#212) |
| S2c | Codex | Codex app-server adapter and shared process helpers | merged (#210) |
| S2a4 | Claude | human control: the `HumanGate` the daemon must pass, the LocalAuthentication helper, attack tests; locked until attended acceptance | merged (#216) |
| S2a5a | Claude | protected server state: one resolver, a root outside the data directory, crash-safe `migrate` | merged (#218) |
| S2a5b | Claude | gate eligibility: effective native sandbox and roots, execution closure, canonical protected paths | merged (#219) |
| S2a6 | Claude | attended gate acceptance kit, with a scripted self-test in CI, and its launchd step; enables nothing | merged (#220, #222) |
| S2d | Grok | Grok stdio adapter (the proven subset only), Keychain env references | merged (#214, #215) |
| H1 | Claude | trusted local use: your own homes, settings and subscription logins; prompts denied at once; wrong_auth_mode; the gate, eligibility, control socket and Keychain references removed | merged (#233) |

H1 removed the gate and related checks and acceptance kit (S2a4–S2a6), along with the Keychain
environment references from S2d.
