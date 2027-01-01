# The portal: one data, event and action layer, with pluggable themes

This is the design record for the portal: its data model, HTTP API, action catalogue, theme contract and security.
To use the portal, read the [portal guide](../portal.md).

Status: P1 and P2 implemented. The snapshot model, read-only CLI export, cross-room event follower, chat overview, local loopback HTTP portal (`rooms portal`), live change stream with resume and reset, and theme folder validation are available. The default theme, orrery (P4), is in place with its actions disabled until the action stage. Actions (P3) and a second design theme (P5) are planned. Each stage in the plan below lands as its own pull request and updates this page to say what is built.

## What it is for

The operator wanted the binary to expose room data as JSON with a subscription to changes, and front ends ("themes") that share a common set of information and actions and each decide what to show. So there is one shared layer that says what is true and what can be done, and any number of themes that decide how to show it.

## The design in one page

- **One model.** A single versioned JSON snapshot describes everything a front end might show: keepers, rooms, agents and their state, goals, shared goals, blockers, workers, and a ready-made list of what needs the operator. The same model is available three ways: `rooms snapshot --json` for scripts, an HTTP endpoint for themes, and a stream of changes for both.
- **One command hosts it.** `rooms portal` is a foreground command the operator starts, like `rooms chat`. It is not part of the server daemon. It reads the room database and the server's status exactly as every other `rooms` command does.
- **Changes are pushed, the snapshot is the truth.** The stream sends whole replaced objects ("this room is now this"), not diffs a theme has to apply. If a theme falls behind or reconnects after too long, it is told to load the snapshot again. A theme can never end up subtly wrong.
- **Actions are a fixed catalogue.** Each one calls the same code path as the matching `rooms` command, as the operator. A theme can never do more than the command line can, and it can only call the actions it declared.
- **A theme is a folder of static files with a manifest.** No inline code, no network access except the local portal, no shell.
- **Live worker control is the same layer, not a second one.** A worker's turn phase and ages are fields of the worker in the model. Interrupt and steer are actions in the catalogue that call the worker-control code.

## What already exists, and what does not

Read from the deployed 0.47.0 source.

Exists and is reused:
- Every read the model needs is already a method that anyone may call without joining a room: rooms, room state, goals and set goals with rollups, blockers, keepers, saved sets and their status, room events, and the server's worker status.
- Room events have one sequence number across all rooms, so one cursor can cover everything. P1 adds the host-wide read query.
- The loopback approval pages already show the right habits for a local web page: bind to 127.0.0.1, check the Host header exactly, check Origin on writes, strict response headers.
- Skills ship as a folder next to the binary in each release. Themes can ship the same way.

Does not exist and has to be built:
- No general local web server, router or JSON API. The approval page server serves one request and exits.
- No HTTP push. P1 follows the global database cursor from the CLI. P2 adds the live model stream.
- Many changes produce no event at all: an agent going quiet or lost, a keeper becoming unreachable, a worker's state in the server database, saved-set changes. The portal has to notice these itself.
- "Operator" today means "the caller's id starts with `human:`", which any process run from a plain shell gets. The web layer therefore has to carry its own protection.
- Sending an ordinary message, or raising a blocker, requires being a member of the room. The chat console solves this by joining as an observer.

## 1. Data model and versioning

### The snapshot

```
GET /api/v1/snapshot          rooms snapshot --json
{
  "api": 1,
  "launch": "…",              // identifies this run of the portal
  "rev": 412,                 // position in the change stream at the moment of the snapshot
  "generated_at": "…",
  "operator": { "id": "human:…" },
  "portal":  { "build": { … }, "disk_build": null, "menu": [ … ] },   // the portal process itself; sent to every theme
  "needs":   [ … ],           // what needs the operator, in order
  "keepers": [ … ],
  "rooms":   [ … ],
  "sets":    [ … ],
  "shared_goals": [ … ],
  "workers": [ … ]
}
```

- **room**: id, name, path, state (open, down, moving), keeper alias or null, the stick holder, `agents`, `goals`, `blockers`, counts, the last message (who, when, first line), last activity time.
- **agent** (a room member): id, harness, `state`, a short "doing" line when known, since when. `state` is one of `working`, `idle`, `stick`, `held`, `lost`. This is the single place where raw membership, liveness and worker status are folded into the five states every mockup used, so themes do not each invent the rule.
- **goal**: id, title, done-when, open or closed, needs-reconfirm, the shared goal it belongs to if any.
- **shared_goal**: id, title, done-when, the rooms it spans, how many of their goals are closed.
- **blocker**: id, title, body, who raised it, when, needs-reconfirm.
- **keeper**: alias, harness, reachable, the rooms and sets it keeps.
- **set**: name, member folders, keeper approval.
- **worker**: id, harness, room id, desired state, hold reason and its remedy text, generation state, queued inputs. With live worker control: turn phase, turn start, last event time.
- **needs**: one entry per thing that needs the operator: an open blocker, a held worker, an item waiting to be reconfirmed. Each has a kind, the room, one sentence, and the names of the actions that deal with it. Lost agents are listed last and marked as informational. Every theme gets the same list in the same order.

A headless agent may also have `queued: { count, oldest_at }` (an ISO timestamp
or null). It counts pending input, not uncertain input. The `long_tool` and
`queued_input` need kinds appear while an active worker exceeds a configured
threshold. The existing whole-object stream carries these changes, with no
new event type. No tool title or output is added to the portal model.

Messages are not in the snapshot. A room's messages are fetched when a theme opens that room:

```
GET /api/v1/rooms/<room-id>/messages?before=<seq>&limit=50
```

### Versioning rules

- The version is in the path (`/api/v1/`) and in every response (`"api": 1`).
- Within a version, fields and list entries may be added, never removed or changed in meaning. Themes must ignore fields they do not know.
- Enumerations may grow. A theme must show an unknown `state` or `kind` as "unknown" rather than break. The contract says so and the theme test checks it.
- A breaking change becomes `/api/v2/`. The previous version keeps working for at least one release, and `rooms portal` refuses to start a theme whose manifest asks for a version it does not serve, with a plain message.
- `GET /api/v1/meta` reports the binary version, the API versions served, and the catalogue of data sections and actions this build has. A theme uses it to hide what is absent, for example interrupt before live worker control lands.

### P1 CLI behavior

Run `rooms snapshot --json` for a consistent view of the room database. Worker status comes from a separate read-only server snapshot. Check `workers_problem` before interpreting a missing worker roster. This command does not initialize or migrate a profile. In chat, `/snapshot` summarizes operator attention and `/rooms` navigates to the rooms.

For P1 CLI output, `launch` is null and `rev` is the room database's durable event sequence at the snapshot. Long-running streams and HTTP launch IDs are separate in P2.

The agent state rule is ordered: a known lost or inactive member is lost, an exactly matched held worker is held, the room owner has the stick, a matched worker doing a turn is working, and other live members are idle. A pane without a stick or a trusted activity signal is idle. A headless worker without a matching live room member appears only under workers and may still contribute a held-worker need. The raw room state, goal status and worker generation state are retained as separate fields. The compact room state reflects room lifecycle. A host snapshot excludes human consoles from the agent list.

Needs are ranked as open blockers, held workers, reconfirmations, then informational lost agents. Existing room and worker order is preserved within a rank. Action names describe the corresponding catalogue entries even before the portal can execute them. If an item needs a manual remedy, its action list is empty.

### Stale and folder-missing workers

`rooms server status` and chat tell the operator when a held worker's usual remedy is not enough (stale) and when its folder is gone. The model carries the same facts, taken from the server's own fields; the portal adds no rule.

- **agent**: `state` keeps its five values. `hold` is `{ reason, folder_missing, stale, boots_held }`, or null when the agent's worker is neither held nor missing its folder. `stale` is `folder_missing`, `room_missing`, `held_across_restarts` or null. A worker that is meant to run and whose folder is missing reports `held` even with a null reason, because it cannot run.
- **worker**: the same `hold` object beside `hold_reason`, so a worker that matches no member can still be shown.
- **room counts**: `stale` and `folder_missing` beside `held`. These two are counted over every worker routed to the room, including one that has not joined or has lost its membership, as the command line's room totals are. `working` never includes a held agent.
- **needs**: a held-worker entry carries the same `hold` object. Within held workers the order is folder missing, other stale, plain holds. A stale worker with no open room has a null room and still appears; no room view would show it.
- **action**: `worker.stop` ends the worker without removing its record. A joined managed member also offers `worker.stop_remove`, which confirms the room, enrollment and exact worker run, requests a stop, then removes the member and record only after exit. `worker.remove` is the separate, stopped-only record cleanup action.
- **stream**: no new event type. A change in any of these fields sends the whole agent, room and worker objects again.

## 2. Events: delivery and resume

### P1 CLI follower

`rooms events --all --follow --json` tails the host-wide room event log as newline-delimited JSON. With `--after N` it replays retained events strictly after N and then follows writes. Save `rev` from each line as the next cursor. Use an explicit room or target filter to keep the existing room-scoped follower.

```json
{"api":1,"rev":413,"event":{"event_seq":413,"room_id":"…","event_type":"message_sent"}}
```

This is the durable room log. The HTTP live model stream (`GET /api/v1/events`), reconnect replay/reset and idle pause are implemented in P2.

### P2 HTTP portal behavior

- `rooms portal [--theme NAME] [--port N] [--no-open]` listens on `127.0.0.1` only, generates a per-run 256-bit in-memory token, writes an owner-only (`0600`) launch page inside `<dataDir>/portal-launch` (`0700`) with a single-use 60-second launch code, and deletes the launch file on first `POST /launch` or expiry.
- `POST /launch` verifies exact `Host`, rejects web `Origin` headers (accepting only absent or `Origin: null` from the local launch file), consumes the code once, and stores the portal token in the origin's `sessionStorage` with a nonce CSP before redirecting to `/`. No cookies are set and the token never appears in URLs or command arguments.
- Every request checks exact `Host` (`127.0.0.1:<port>`) and rejects foreign `Origin` headers with `403`. Every `/api/v1/*` request requires the token in `X-Portal-Token` or `Authorization: Bearer` (query parameters are refused with `401`).
- Static theme files are served strictly from inside the validated theme folder with a fixed extension allowlist, `realpath` symlink containment, no access to `theme.json`, and a strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`).
- `rooms portal --themes` lists built-in themes and `rooms portal [--theme NAME] --print` shows a theme's declared data sections and actions before running. Starting the portal refuses to run inside an agent session.
- `GET /api/v1/meta`, `GET /api/v1/snapshot`, `GET /api/v1/rooms/<room-id>/messages`, and `GET /api/v1/events` enforce the theme's declared `uses.data` sections and never mutate the room or server databases. Resuming `/api/v1/events` (via `after` or `Last-Event-ID`) requires a matching `launch` id; missing or mismatched `launch` (including a CLI snapshot cursor where `launch` is `null`) emits `reset`. The event stream runs zero background polls while no client is connected. The snapshot also includes `message_body_limit` (`max_bytes`, `warn_bytes`) as protocol metadata, independent of the theme’s requested data sections.

### What is sent

One long-lived stream:

```
GET /api/v1/events?after=<rev>&launch=<launch>   rooms events --all --follow --json
```

Each event has a `rev` (a counter that only goes up within one run of the portal) and one of these kinds:

| kind | payload | when |
|---|---|---|
| `room` | the whole room object | anything about that room changed |
| `keeper` | the whole keeper object | reachability or what it keeps changed |
| `worker` | the whole worker object | desired state, hold, generation, turn phase |
| `set`, `shared_goal` | the whole object | changed |
| `needs` | the whole list | the list changed |
| `message` | room id and one message | a new message in any room |
| `removed` | kind and id | a room, keeper, worker or set went away |
| `reset` | nothing | load the snapshot again |

A theme keeps its objects by id and replaces them. It never applies a partial change.

### How the portal notices changes

- Room events: one query for "events after N in any room", every 250 ms. This query is new and small; the sequence number is already global.
- Everything that produces no event (agent liveness, keeper reachability, worker state, sets): the portal rebuilds the affected parts of the model every 2 seconds and sends only the objects that differ from what it last sent.
- It does none of this while no theme is connected. An idle portal costs nothing.

### Resume after a disconnect

- The portal keeps the last 1,000 events in memory.
- A reconnecting theme sends the last `rev` it saw. If the portal still has everything after it, it sends just those. If it does not, or the `launch` id differs because the portal was restarted, it sends `reset` and the theme loads the snapshot again.
- That is the whole recovery rule. It is always correct, because the snapshot is the truth and events only keep it fresh.
- Room messages have their own durable sequence numbers. After a reset, reload the open conversations and merge messages by sequence.
- Declare `keeper_messages` to receive `keeper_message` with payload `{alias, message}` and read `GET /api/v1/keepers/<alias>/messages?limit=N`. The history response is `{api, alias, inbox, messages}` with the latest N messages ordered oldest first. Each message has `seq, alias, inbox, request_id, direction, from, body, at, delivery`. The sequence is separate from room history. The keeper model, history and stream share an opaque `inbox` token. It stays the same across a same-session reattach but changes on alias takeover or re-registration. Clear any cache scoped to the old token and ignore its late messages. An unregistered alias has `inbox: null` and empty history. Reload keeper history after a reset too.
- Messages have no size limit. Lists and the stream carry at most the first 4 KiB of a body; a message that was cut adds `body_truncated: true` and its full `body_bytes`. Read all of it with `GET /api/v1/rooms/<room-id>/messages/<seq>` or `GET /api/v1/keepers/<alias>/messages/<seq>`, which answer `{api, message}`. In the shared client that is `portal.fullMessage("rooms" | "keepers", id, seq)`, and `RoomsPortal.fullMessageButton(portal, kind, id, message)` makes a ready button, or null for a whole message.

## 3. Actions and authorization

### The catalogue

```
POST /api/v1/actions/<name>     body: JSON     answer: { "ok": true, … } or { "ok": false, "code": "…", "message": "…" }
```

| action | does | same as | level |
|---|---|---|---|
| `blocker.answer` | answers a blocker and closes it | `rooms room send --resolves` | normal |
| `room.message` | sends to a room, one exact member id (`to_agent_id`), or a deduped list of member ids (`to_agent_ids`, max 64, mutually exclusive with `to_agent_id`), with optional `delivery_hint` (`normal` or `interrupt`) | `rooms msg send` | normal |
| `keeper.message` | sends privately to a registered keeper inbox (optional `inbox` fails with `keeper_changed` if the alias was replaced) | native keeper delivery | normal |
| `keeper.assign` | sets or clears a room's keeper | `rooms keeper set` / `clear` | normal |
| `keeper.unassign` | clears a room's keeper when its expected alias still matches | `rooms keeper clear` | normal |
| `keeper.open` | opens a desktop session ready to register as a new keeper, or returns the line to paste | `rooms keeper open <alias>` | normal |
| `keeper.start` | starts a Claude keeper on the rooms server; it registers itself | `rooms keeper start <alias>` | normal |
| `keeper.restart` | restarts a server-run keeper in the same session | `rooms keeper restart <alias>` | confirm |
| `keeper.stop` | stops a server-run keeper and removes its inbox | `rooms keeper stop <alias>` | confirm |
| `keeper.rename` | renames a keeper; its rooms and conversation carry over | `rooms keeper rename <alias> <new-alias>` | normal |
| `keeper.remove` | unregisters a keeper the server does not run; its rooms lose their keeper | `rooms keeper unregister <alias>` | confirm |
| `member.remove` | removes an unmanaged pane member without closing its pane or retiring the room | `rooms kick --force` (preserving the room) | confirm |
| `goal.confirm` | keeps a goal after a restart | `rooms goal confirm` | normal |
| `goal.close` | closes a goal with evidence | `rooms goal close` | normal |
| `worker.resume` | resumes a held or paused worker | `rooms server resume` | normal |
| `worker.restart`, `worker.pause`, `worker.stop` | as named | `rooms server …` | confirm |
| `worker.ack_reminder` | steers an idle worker with `"Run: tt ack <token>"` for its current unacknowledged held delivery | `tt server steer <worker> "Run: tt ack <token>"` | confirm |
| `worker.stop_remove` | stops the confirmed joined worker, verifies exit, then removes its member and record | — | confirm |
| `worker.remove` | removes a stopped worker record once nothing of it is running | `rooms server remove` | confirm |
| `room.invite` | adds a headless member to an existing room on the running server | `rooms invite <harness> --headless` | normal |
| `room.up` | reopens a down room and retries one verified bootstrap hold in the same session | `tt room up <worker>` | confirm |
| `room.reopen` | opens a room that is down and not moving, under the folder's launch lock, for the one shutdown the confirmation names; starts no workers | the reopening step of `tt up` | confirm |
| `room.close` | closes a whole room in one step: stops and removes its workers, removes its other members, then archives or deletes it. The room's menu offers it as **Close room** and **Delete room** | none | confirm |
| `room.archive` | hides an unused room from active listings while keeping history, open goals and keeper designation | `rooms archive <room>` | normal |
| `room.restore` | brings an archived room back to the active fleet | `rooms restore <room>` | normal |
| `room.delete` | deletes an empty room and its history while leaving folder files untouched | `chat /delete <room>` (unlike `rooms room remove`, keeps `.talking-stick/room.toml`) | confirm |

For **New keeper**, Orrery has a dashed plus at the top left of the map and
Lens has a **+ New keeper** line under Keeper. Type a name and choose Claude
desktop or Codex desktop; Antigravity is listed switched off because it has
no keeper inbox. On macOS the portal brings the app forward on a new session
with the registration line typed in. Press Enter there. The keeper shows as
waiting until its own session registers, then appears on its own and the
panel offers the rooms that have no keeper. One request is outstanding at a
time: the name and the apps stay locked until the keeper registers or you
choose **Start over**, and after an answer that could not be read the same
app button repeats that one request and opens nothing new. A room offered
there is assigned only if it still has no keeper and the keeper is still the
registration that was shown. Where the app cannot be opened
the panel shows the line to paste into a session you start yourself. The
portal never registers a keeper: `keeper.open {alias, harness}` takes a
checked name and one of the listed apps, builds its own link to one fixed
keepers folder, and refuses a name that is already registered. The snapshot
carries the choices as `keeper_menu`, sent with the `keepers` section.

**Start** in the same panel runs the keeper on the rooms server instead and
comes first; the desktop apps follow under their own caption. It is the one
route that needs nothing typed: `keeper.start {alias, full}` starts a
restricted Claude keeper unless `full` is true, with Remote Control on, and
answers `{alias, harness, status, restricted}`. `keeper_menu` now has two
entries, `keeper.start` then `keeper.open`; the start choice is disabled with
a reason when the server is not running. A keeper the server runs that has
not registered yet is in `starting_keepers` as `{alias, harness, server,
menu}`; once registered it is in `keepers` with the same `server` object,
`{state, hold_reason, restricted, remote, remote_url}`, and `keeper.restart`
and `keeper.stop` in its `menu`. `remote` is `on`, `off`, `unavailable` or
`pending`, and `remote_url` is the link to the session when Remote Control
is on. A theme that declares `keepers` receives `keeper_roster` with payload
`{starting_keepers, keeper_menu}` when either changes. `keeper.restart
{alias}` and `keeper.stop {alias}` answer `{alias, desired}`. Stop leaves
the entry in Claude's own session list.

Every keeper's `menu` ends with one removal entry labelled **Remove keeper**:
`keeper.stop` for a keeper the server runs, `keeper.remove {alias, inbox}`
for any other. Both carry `effect`, the words for the confirming control, and
`note`, one or two sentences on what is left behind (where its rooms go and
what becomes of its session), which a theme shows while the action waits for
its confirmation. `keeper.remove` answers `{alias, removed: true}`. The
built-in theme shows a keeper's state as a mark, not a sentence; the shared
client's `keeperMark(keeper, registered)` builds it and keeps the words as
the dot's accessible name.

A registered keeper's `menu` has **Rename** just before the removal entry:
`keeper.rename {alias, inbox}` with `input: "new_alias"`. A menu item with
`input` needs one typed value under that argument name before it is sent, so
a theme shows a field in place of running it; the shared client's
`managementActions` leaves such items out unless the view passes `ask(item)`.
`keeper.rename {alias, new_alias, inbox?}` answers `{alias, previous_alias,
inbox, server_run, remote_title, keeper_told, notice}`: `notice` is
`delivered`, `queued` or `unsent` for the note sent to the renamed session,
and `keeper_told` is true only for `delivered`. It refuses with
`keeper_changed` when `inbox` is no longer that keeper's,
`keeper_alias_in_use` or `invalid_input` for the name (a name any server-run
keeper has or started with is in use), and `target_active` for a server-run
keeper that has not registered or is stopping. The stream then removes the old
alias and adds the keeper under the new one. For a server-run keeper,
`server.remote_title` is the title Claude's session list is known to still
show while it differs from `keeper <alias>`, otherwise `null`.

For **Add member**, Orrery has a dashed plus in the member orbit and a sheet
button on narrow screens. Lens shows **Add:** below the member list. The
picker defaults to Full access, like the CLI. Turn on Restricted before
choosing a harness to refuse tool requests that require approval. Choosing an
enabled harness starts a headless worker. On a profile's first full-access launch, `room.invite`
and `room.start` return `409 headless_access_confirmation_required` before creating a worker or
folder. The shared client asks the operator and sends a new request with `confirmed: true` if
accepted. The server saves the acknowledgment for this profile, shared with the CLI. Restricted
launches do not ask or record acknowledgment. An invitation can
spend tokens and run tools. A stopped seat, if reused, starts a new session as
with `rooms invite --headless`. Use Resume instead to keep a held worker's
session. The portal does not install or start the server service.

Theme authors can read `room.menu` for the `room.invite` entry. Its choices
carry `args` (room and harness), a label, an enabled flag and a reason when
unavailable. The POST accepts `room_id`, `harness` and optional boolean
`restricted`. Availability is advisory. The action checks the room, server
and seat again before adding a worker. Success reports the invitation, not a
completed join. The new member appears on the live stream when it joins.

- **Request format.** Send JSON `{request_id, args, confirmed?}` with the header token and exact portal Origin. The opaque `Origin: null` exception belongs only to the one-time launch-code exchange. The response is `{ok:true,result}` on success and carries a code and message on refusal.
- **Arguments.** `room.message {room_id, body, to_agent_id?}`, `keeper.message {alias, body}`, `blocker.answer {room_id, blocker_id, body}`, `keeper.assign {room_id, alias, if_unassigned?, inbox?}` (null clears; `if_unassigned: true` refuses a room that already has another keeper, and `inbox` refuses an alias whose registration is no longer the one with that snapshot `inbox` token; both answer `keeper_changed`), `keeper.unassign {room_id, alias}`, `keeper.open {alias, harness}`, `keeper.start {alias, full}`, `keeper.restart {alias}`, `keeper.stop {alias}`, `keeper.remove {alias, inbox?}` (`inbox` refuses, with `keeper_changed`, a name whose registration is no longer the one with that snapshot `inbox` token; a server-run keeper is refused the same way and goes through `keeper.stop`), `member.remove {room_id, agent_id, joined_at}`, `goal.confirm {room_id, goal_id}`, `goal.close {room_id, goal_id, status, evidence}` (status is done, failed or withdrawn), `room.archive {room_id}`, `room.restore {room_id}`, `room.delete {room_id, name}`, `room.close {room_id, name, then, members}` (`then` is `archive` or `delete`; `members` is the fingerprint the menu entry carries), `worker.remove {room_id, worker_id}`, `worker.stop_remove {room_id, worker_id, agent_id, joined_at, worker}` (the last argument fingerprints the displayed worker record and live run), `worker.ack_reminder {room_id, worker_id, token}` (offered and accepted only when the live server advertises the `ack_reminder` control capability; queues a distinct fail-closed `ack_reminder` control request without storing raw `steer_text`, refused unless the worker's live idle generation and folder routing still match that exact unacknowledged held delivery and room, and revalidated before dispatch without publishing the token in room history), `{worker_id}` or `{worker_id, room_id, desired_version}` (optional pair traveling together) for `worker.stop`, and `{worker_id}` for `worker.resume`, `worker.restart`, and `worker.pause`.
- **Message results.** `delivery_status` distinguishes queued, delivered, held and refused. A successful room send with an event sequence was posted regardless of delivery status. Held or refused can mean the recipient was not woken, not that the room message failed. For a private keeper message, refused means it did not go out and held means the outcome is uncertain. Render the operator's own messages and replies from the stream, not local echo. A keeper stream row may have null delivery before the action settles. The action answer gives the initiating tab its delivery result and a later history read includes the settled value.
- **Private keeper replies.** The native envelope gives the registered session a `tt msg reply` command. The reply must come from that inbox's verified process. In chat, use `/keeper message <alias> <text>` and `/keeper messages <alias>` for the same private conversation. The portal stores both sides separately from room events, and a different harness session taking over the alias does not inherit that conversation.
- **One code path.** Actions share the CLI's command methods. Private keeper messages use the same registered inbox and native transport as keeper notices.
- **Levels.** "confirm" means the request must carry `"confirmed": true`, and the catalogue tells themes which actions need it, so every theme asks before the same things.
- **Double sends.** A theme sends a request id with each action; the portal remembers the answer for a minute from completion. Retry only the same intent with the same id, within the shared client’s short retry window. Do not reuse an id across a portal restart. If the retry window expired, check the conversation or current state before making a new request.
| `portal.restart` | starts the portal again on the build on disk, keeping its port and session token; `build` must be the disk build that was shown | none: stop and run `rooms portal` again | confirm |
| `portal.update.check` | fetches the checkout's remote and reports whether its main branch moved; refuses a checkout that is dirty, off the main branch, or unable to fast-forward | none: read only apart from the fetched refs | normal |
| `portal.update.build` | builds commit `to` (must be the one on offer) in `.git/rooms-update/candidate`, apart from everything running | `portal.update.discard` | normal |
| `portal.update.install` | builds `to` if not yet built, rechecks that the confirmed busy workers have not changed (pausing in `ready` with the built candidate if they did), then fast-forwards the checkout to `to`, swaps the built output in, and restarts the server service and portal; `from`, `to` and `confirm` must match what was shown | automatic when the server does not report the new build: the earlier build and commit are put back and the server restarted | confirm |
| `portal.update.discard` | removes the held build of `to` | build again | normal |

- **Errors** use the existing error codes and messages, so a theme can show the same words the command line prints.
- **The portal itself.** `portal.build` is the build this portal process loaded (`id`, `label`, `version`, `commit`), read from the stamp `npm run build` writes to `dist/build.json`. `portal.disk_build` is set while a different build is on disk, and `portal.menu` holds `portal.restart` when the portal can start itself again. A change is sent as a `portal` stream event to every theme, whatever data it declares. `GET /api/v1/meta` reports the same `build`.
- **Restart.** `rooms portal` runs the web server as a child process and keeps the terminal, the port and the session token in the small parent. Once the child says it is listening on the private channel between the two processes, the parent gives it the port and token there, never in arguments or the environment. On `portal.restart` the parent starts one replacement from the build on disk and waits for it to load the requested build and bind a private test listener. A failed check returns an action error without closing the old child. Once the replacement is ready, the old child answers and exits, and the parent activates the same replacement on the old port with the same token and no launch file. The page's stream ends, its reconnect finds a new `launch` and reads the snapshot again; when `meta.build.id` differs from the build the page loaded with, the page loads again and restores the view the theme hands over. The parent keeps running its original code until `rooms portal` is run again, so it does nothing but this. Startup and shutdown have deadlines. A terminal stop cancels any restart; a child that will not exit is killed after the shutdown grace period. `TT_PORTAL_NO_RESTART=1` runs the portal in one process with no restart, and so does the compiled standalone binary for now.
- **Update.** `portal.update` is present when the portal runs from a git checkout: `phase` (`idle`, `checking`, `current`, `available`, `building`, `ready`, `installing`, `failed`), `message`, the plan (`from`, `to`, `target`, `commits`, `subjects`), `busy` and `running` while an update is available or ready, `reconfirm` when busy workers changed mid-build, the tail of the build `log`, the `last` result and a `menu` of the steps on offer now, each disabled with a reason where the update cannot run (not macOS, no server service, a service from another installation, a portal that cannot restart itself). The portal schedules quiet background checks (`checkQuiet()`) that stay silent on transient or offline errors. The candidate is built from `git archive` of the target commit with `TT_BUILD_COMMIT` set, using the server's Node; its dependencies are the checkout's own unless `package.json` or `package-lock.json` changed, in which case `npm ci` runs in the candidate. A marker file is written only after the build ran and the built `cli.js --version` started, and install refuses a candidate without it. Install keeps the replaced output in `.git/rooms-update/previous`. The running server writes `build.json` (its pid, start time and build) in its state folder; install waits for a different server process to report the new build before it restarts the portal, and otherwise renames the earlier output back, returns the checkout with `git reset --keep`, and restarts the server again. The result is kept in `portal-update.json` in the data folder, which `rooms server status` and chat read. No drain: workers restart mid-turn as with any server restart, which is why the confirmation names them and is rechecked right before install.

### What can never be done through the portal

Answering a worker's permission prompt, changing a worker's permission mode, registering or unregistering a keeper inbox, `rooms gc` cleanup, installing a harness, skill or service, running a shell command, or reading a file. These are not in the catalogue and there is no generic "run a command" action.

One narrow exception was added later, at the operator's request: updating shrooms itself from its own development checkout (`portal.update.*`, below). It is a fixed sequence with no free-form input. The only arguments are full commit ids that must equal what the portal already found by itself, the commands it runs are fixed (`git fetch`, `git archive`, `git merge --ff-only`, `npm ci`, `npm run build`, and a restart of the installed server service), and it refuses any checkout that is not a clean main branch able to fast-forward. It builds the code the checkout's own remote publishes, which is what the operator would run in the terminal. `rooms update`, for installed releases, is still not reachable from the portal.

### Who the portal is

- `rooms portal` refuses to start inside an agent's session, the same way `rooms gc` refuses to apply. It runs only from the operator's shell.
- It acts as the operator, `human:<user>`, which is what the existing checks expect.
- To send an ordinary message, the portal joins that room as an observer the first time it is asked to, exactly as the chat console does, and leaves when the portal stops or after ten idle minutes. Its messages appear in the room as the operator's.
- The portal adds no authority of its own. If a command would refuse, the action refuses with the same error.

## 4. Themes

### What a theme is

A folder:

```
themes/orrery/
  theme.json
  index.html
  theme.css
  theme.js
  (images, fonts)
```

```
theme.json
{
  "name": "orrery",
  "title": "Orbital",
  "api": 1,
  "entry": "index.html",
  "uses": {
    "data":    ["needs", "rooms", "keepers", "shared_goals", "messages"],
    "actions": ["blocker.answer", "room.message", "keeper.assign", "worker.resume"]
  },
  "optional": { "actions": ["worker.interrupt"] }
}
```

- **Declared use is enforced.** The portal refuses any action the running theme did not declare, and does not send data sections it did not ask for. `rooms portal --theme <name> --print` shows what a theme can see and do before it runs.
- **Static files only.** The portal serves files from inside the theme's folder and nothing else, with a fixed list of file types.
- **No inline code and no outside network.** Every page is served with a content policy that allows scripts, styles, images and fonts from the portal itself and connections to the portal itself, and nothing else. A theme cannot load a script from the internet or send data anywhere. The current single-file mockups each split mechanically into one HTML, one CSS and one script file.
- **A shared client.** The portal serves a small script, `/portal.js`, to every theme. It does the transport (load the snapshot, follow the stream with resume and reset, read a room's messages, and keep every section it was sent current, including sets and shared goals; and call actions) and it holds the one implementation of how members are named: `RoomsPortal.memberLabel(member, room)`, `memberLabelAcrossRooms`, `memberDetail`, `workerLabel`, `workerLabelAcrossRooms` and `needText(need, state)`. For actions it offers `RoomsPortal.actions()`, the actions the portal lists that the theme also declared, each `{ name, confirm }`, and `RoomsPortal.act(name, args, { confirmed, requestId })`, which resolves to the portal's answer with its `request_id` and never throws for a refusal. An action that is not offered, or one marked confirm without `confirmed: true`, is refused in the client and nothing is sent. When it is not known whether a request was carried out, because the portal could not be reached (`unreachable`) or its answer could not be read (`uncertain`, on any HTTP status), the answer says `retry: true`, and a theme may repeat the call with the same `requestId`. The client sends a repeat only for an id that this connection issued, for the same action and arguments, within 45 seconds of the first attempt. That is inside the minute for which the portal remembers a finished request, so a repeat cannot be carried out twice. Any other repeat, including one after a new `connect()` or after the portal was launched again, is refused in the client with `retry_expired` and nothing is sent; the theme then tells the operator to check whether the action went through before sending it again. Nothing is echoed locally: a sent message appears when it arrives on the stream. A keeper's private conversation is read with `portal.loadKeeperMessages(alias)` and follows the `keeper_message` stream event by sequence. Each read replaces what the client held, keeping beside it only messages that arrived on the stream while the read was under way, so an emptied conversation shows as empty. After a reset, conversations already opened are read again. A keeper's conversation is dropped when the keeper is removed, so the next keeper to register under that alias starts with none. A thread opened with `loadKeeperMessages` stays open until `portal.closeKeeperMessages(alias)`, and an open thread is read again whenever its conversation is dropped and a keeper holds the alias. The portal marks a keeper, its messages and its history with an opaque `inbox` value (null when there is none). The client drops the conversation when that value changes under one alias. It shows a marked message or history only under a registered keeper carrying that same mark, so nothing appears while no keeper is registered under the alias, and a history marked null shows nothing. Only data from a portal that marks nothing at all is taken as it comes. This holds in either order of arrival: the history read and the stream are independent, so the thread is read again once the stream has announced the new keeper. A theme that uses it contains only presentation. Using it is optional; the HTTP contract is the real interface, and the naming rule below binds a theme either way. The path `/portal.js` belongs to the portal: a theme's own file of that name is never served.
- **Where themes live.** Built-in themes ship in each release, in a `themes/` folder next to `skills/`. Whether an operator may also point the portal at a theme folder of their own is a question for the operator below.
- **Choosing one.** `rooms portal --theme <name>`; the last choice is remembered. One theme per run. `rooms portal --themes` lists them.

### What every theme must do

So that themes differ in look and not in what they hide:
- show the `needs` list, in order, and offer each entry's actions;
- show a held worker and an open blocker so that they cannot be missed;
- show a room's keeper and let it be changed without dragging;
- show an unknown state as unknown;
- ask before every action marked "confirm";
- work without animation when the browser asks for reduced motion;
- name members by the rule below.

**How a member is named.** Internally a member is `harness:id`. A theme does not put that in front of the operator.
- A member's label is its harness: `claude`, `codex`, `agy`, `grok`. The room it sits in is the context.
- Only when two members of one harness are in the same room does each gain the shortest part of its id that tells them apart, starting at four characters: `claude 1a2b`.
- The full `harness:id` appears only in a detail view or a tooltip, never as the main label.
- A person is shown by their username alone, whatever else their id carries.
- The harness in a label is the one the id starts with (`agy`, not `antigravity`), so a member is named the same way in the roster, as a message's sender and as a need's subject.
- In a list that spans rooms, such as the needs list, the label is followed by the room's short name, because there the room is not the context.
- A server worker that is a member of its room is named as that member. One that is not yet a member is named by its harness, with its worker id added only when another such worker of the same harness is in the same room.
- The snapshot's `summary` for a need names its subject by full id. A theme builds that sentence from the need's kind and subject with the same labels, and uses `summary` as sent only for a kind it does not know.
- No invented or generated names, in themes, sample data or documentation.
- Keeper aliases are not members' names and are shown as they are.

A theme may leave out anything else: goals, sets, workers, messages.

### The orrery theme (default)

`themes/orrery` is the built-in default: `rooms portal` uses it when no theme was chosen or remembered, and falls back to `basic` if it is missing.

- **Fleet.** Each keeper is a dotted fairy-ring orbit labelled with its alias, harness and room count; an unreachable keeper's ring and label turn amber. Rooms sit on their keeper's orbit as domed caps with one arc per member, coloured by state, a member count and a one-word cue. Open blockers and held workers add a red or amber outline and a numbered badge. Rooms with no keeper share a dashed "No keeper" ring. The layout is computed from the data for any number of keepers and rooms, shrinking the caps when many rooms share the screen; below 900 pixels wide it becomes a plain list.
- **Room.** Clicking a room, or pressing Enter on it, opens its members around a core, each with a state ring (stick, working, idle, held, lost, or unknown for any other value), its label and a short line about what it is doing. A spoke joins the core to the stick holder. A worker whose folder is missing has a broken red ring; a stale one has a dotted outer ring; the detail says which. When an agent carries `queued` with a count above zero, its satellite shows the count and its detail says how many inputs wait and for how long. Escape, "All rooms" or the dimmed backdrop returns to the fleet.
- **Needs.** A dock that is always on screen lists `needs` in snapshot order, each sentence from `needText`, with the entry's actions as buttons and a button to open its room.
- **Sheet.** Beside an open room: its keeper with reachability and a "Change keeper" list (every keeper and "none"), blockers and held workers with their remedy, the selected member's detail, the members, goals and shared goals, recent messages, and a message panel whose target is the room, one member or the room's keeper. A keeper view, reached from a keeper's orbit label or the sheet, lists that keeper's rooms and reachability with the same message panel addressed to the keeper.
- **Actions.** A control is enabled only when the shared client offers `RoomsPortal.act` and `RoomsPortal.actions()` lists its action; otherwise it, the keeper change and Send stay disabled and say "Actions arrive with the next portal update" (or "Sending arrives…"). The theme asks first when the catalogue marks an action `confirm` (and always for restart, pause, stop and remove), and lets a room be dragged onto another keeper's orbit only when `keeper.assign` is offered. An action that needs words is never one click: answering a blocker or closing a goal opens the room with a field beside that blocker or goal, with its own Send. A sent message is not echoed; it shows when it arrives on the stream.
- **Sending, retries and delivery.** While an action is on its way, its control (or Send) reads "Sending…" and stays disabled through every redraw, so a second click sends nothing. When it is not known whether a request went through, the page says so, and the control offers "Try again" only while what is on screen is exactly what was sent: the same words, the same recipient, the same keeper. "Try again" repeats that request under its id. Anything changed is sent as a new request, and the control reads as usual. A private message can be sent only to a keeper whose inbox the portal identifies, and a draft or a request waiting to be repeated belongs to that inbox, so neither follows an alias that another inbox takes. If the portal says that id has expired, the control is enabled again with "Not sent again. Check the conversation before sending it once more." An accepted `room.message` was posted to the room whatever its `delivery_status`, so its draft is cleared and it is never offered again; a short line beside Send says what happened: "Posted · waiting for delivery" (queued), "Posted · delivery held" (held), "Posted · recipient not woken" (refused, to one member) or "Posted · no recipient was woken" (refused, to the room), and "Posted" (delivered or no status). An answer that does not name the room event is not taken as posted: the words stay, with "Not confirmed: check the room before sending again". What happened to a message is said beside its Send, never in the needs list. The line goes when the operator types in that box or sends again. An accepted `keeper.message` went out only when queued or delivered ("Sent · waiting for delivery", "Sent"). Refused did not go out: the words stay, with "Not sent: the keeper could not be reached". Held is unconfirmed: the words stay, with "Not confirmed: check the conversation before sending again", and the old request is not offered as "Try again"; only an answer marked `retry: true` is.
- **Drafts.** Unsent words are kept per room or keeper inbox. A room draft addressing a keeper (`@alias` or `/keeper message alias …`) pins that keeper's inbox id; if the alias is replaced by another session, the draft stays put and refuses to send until explicitly re-addressed. A finished send clears only its own draft, and only if that draft is still exactly what was sent.
- **Dragging.** While a room is being dragged, stream updates and resizes wait and are drawn once when the drag ends. Losing the pointer mid-drag cancels it without assigning.
- **Keeper conversation.** The manifest lists `keeper_messages` under `optional.data`. Entering a keeper view reads that keeper's private conversation once with `loadKeeperMessages(alias)`, and every redraw shows `keeperMessages(alias)` oldest first: the operator's questions as "you", replies under the keeper's alias, each body as text and its time like room messages, and for a question its delivery word (queued, delivered, held, refused) once it has one; no word yet is not a failure. A new reply on the stream is added at the end. An empty conversation says "No messages with this keeper yet."; a read that fails says "The conversation could not be read." and the rest of the view keeps working. Leaving the view (closing the sheet, opening a room or another keeper) calls `closeKeeperMessages(alias)` for the keeper left; redraws of the same view do neither. A shared client without these functions keeps a quiet placeholder. The message panel is addressed to the keeper, and drafts and retries stay scoped to its inbox.
- **Need kinds.** Besides blocker, held, reconfirm and lost, `long_tool` shows as "long tool", `queued_input` as "waiting input" and `held_delivery` as "delivery held" with its CLI steer remedy kept unbroken in a code chip and a confirmed **Send ack reminder** action naming the worker and token. Any other kind is tagged "unknown" and still shows the shared client's sentence.
- **One look, nothing stored.** The fairy-ring shapes are always on; there is no mushroom, light or dark setting. Light or dark follows the system's colour-scheme preference, and reduced motion turns off every animation and transition. The theme keeps nothing in local storage or cookies; only the shared client keeps the portal token in the tab's session storage.
- **Contrast.** State text reaches 4.5:1 and state rings 3:1 against both backgrounds; `tests/portal-orrery.test.ts` checks the palette.
- **Trying it.** `scripts/try-pr <PR>@<SHA> portal-orrery --no-chat` seeds scratch rooms, keepers and workers and starts the portal with this theme without opening a browser; `portal-labels` does the same for member labels with the basic theme. Stop either with Ctrl+C; the scenario exits 0 then, and fails if the portal stops with an error on its own.

## 5. Security on a shared machine

- **Local only.** The portal listens on 127.0.0.1, on a port the system picks unless one is given. It is not reachable from another machine.
- **A token for each run.** A random 256-bit token is made at start and lives only in the portal's memory. Every data and action request must carry it in a header. Without it the answer is 401.
- **Getting the token to the browser without showing it.** The portal writes a small page to a private folder (owner only), containing the address and the token, opens that file in the browser, and deletes it after the first load or after a minute. The token is never on a command line, where other users on the machine could see it in the process list, and never in a web address the browser sends to a server. The theme keeps it in the page's own session storage, which is separate for each port.
- **No cookies.** Cookies on 127.0.0.1 are shared by every port, so a cookie would be handed to any other local web server the operator happens to open, for example a development server. A header token is not.
- **Requests from other pages are refused.** The Host header must be exactly the portal's address, which defeats a web page that tricks the browser into treating a hostile name as local. Writes must come from the portal's own origin and must carry the token header, which another site cannot add.
- **Nothing sensitive in the default feed.** The model carries titles, states and messages that are already in the room. It does not carry file contents, credentials, permission prompts or a worker's turn output.
- **What this does not protect against.** Any process running as the operator's own user can already read the room database and run `rooms` commands. The portal's protections stop other users on the machine, other web pages, and agents inside a room from using it by accident or through the browser. They are not a wall against hostile software already running as the operator. Live worker control has the same limit.
- **Remote use.** Over SSH the portal does not open a browser. Reaching it through a forwarded port works in principle; whether to support it is recorded under the decisions below.

## 6. How live worker control fits

- Its first slice gives each worker a turn phase (model, tool, permission), a turn start and a last-event time. Those are fields of `worker` in this model, and of the agent's `state` where the worker is in a room. A theme shows "busy for nine minutes on the model" from the same data `rooms server status` uses.
- Later slices give `rooms server interrupt` and `steer`. The actions `worker.interrupt` and `worker.steer` call that code. They appear in the catalogue when the binary has them, and a theme lists them as optional.
- Its stall notice becomes an entry in `needs`.
- A worker's raw turn output (`rooms server watch`) is not in the snapshot or the stream. If it is ever shown in the portal, it is a separate, explicitly declared data section, fetched only when the operator asks for one worker's turn. Whether to allow that at all is recorded under the decisions below.
- Neither goal waits for the other. The first three stages here need nothing from it.

## 7. Staged plan

Each stage is designed, implemented, reviewed and tested by different agents, as `AGENTS.md` requires.

| Stage | What | Acceptance |
|---|---|---|
| P1 Model | The snapshot builder, the five-state rule, the `needs` list, the cross-room event query, `rooms snapshot --json`, `rooms events --all --follow --json` | Snapshot matches a fixture profile field by field. Building it writes nothing: the databases are byte-identical before and after. Each of the five states and each kind of need is produced by a test. Unknown enum values pass through. |
| P2 Portal and stream | `rooms portal`, the token and the private launch page, Host and Origin checks, the content policy, `/snapshot`, `/meta`, `/events` with resume and reset, serving a theme folder | Refused: no token, wrong token, wrong Host, a request from another origin, a path outside the theme folder. A client that disconnects and returns gets exactly the missed events; one that returns too late, or after a portal restart, gets `reset`. No polling while nobody is connected. Refuses to start inside an agent session. |
| P3 Actions | The catalogue, the action endpoint, the observer membership, declared-action enforcement, request ids | For every action, the database and room events equal those left by the matching command. An undeclared action is refused. A "confirm" action without confirmation is refused. A repeated request id acts once. Nothing outside the catalogue is reachable. |
| P4 Default theme | The shared `/portal.js`, the theme contract documented, the theme the operator picks as default built on real data, themes packaged in the release | Every item in "What every theme must do". Works with the stream stopped and restarted. Loads nothing from outside the portal. |
| P5 Second theme | A second theme with a different layout, on the same contract with no change to P1 to P3 | The same list. If it needs a change to the model or the catalogue, that change is reviewed as a contract change, not slipped in. |
| P6 Worker controls | `worker.interrupt`, `worker.steer`, turn phase in the model, the stall notice in `needs` | As for P3, once live worker control is merged. |

Notes on the stages:
- P1 is useful by itself: a keeper session or a script can read the whole picture in one call, which today takes six commands.
- P4 and P5 are where the design mockups become themes.
- Each stage is its own pull request with the usual gates. P4 and P5 change what the operator sees, so they need a check in a real browser and the operator's acceptance on real data.
- The design was approved before any stage started.

### Room management

Room, member and keeper actions come from the same catalogue in Orrery and Lens.
In Orrery, use right-click, touch and hold, Menu or Shift+F10 on an object, or
the ellipsis in its sheet. Lens puts a short action line under each item.
Stop ends a headless worker's process. Remove deletes its stopped worker record,
or removes a pane member from the room without closing the pane. Unassign leaves
the keeper inbox registered.

A room's menu closes the whole room in one step with `room.close
{room_id, name, then, members}`. `then` is `archive` (**Close room**) or
`delete` (**Delete room**). `members` is a fingerprint of what the operator
confirmed: the room's worker records and its other members at the moment the
menu was built and, for a delete, the open goals and blockers it discards.
The server refuses the action when any of them has changed, so the
confirmation always describes what is acted on. It checks before the notice,
again after it and before anything is stopped, and once more inside the
final write. The entry's `note` is that confirmation. It
says that running workers are told, stopped and removed with work in
progress interrupted, that other live members are told and removed, that
members which have already ended are only cleared away, and what is kept or
deleted for good. The themes report the outcome as one line, **Room closed**
or **Room deleted**; the answer still carries each member's result.

This is the immediate speed. A graceful close, in which members answer the
existing `tt down` request with `tt park` before anything stops, is planned
as the default with this path as **Stop now**.

The server takes the room's launch lock and first tells the room. One
message, addressed to every member and delivered through each member's usual
wake path, says the operator is closing or deleting the room and asks members to
save what they can. It is a notice,
not a question: the server waits `TT_ROOM_CLOSE_NOTICE_MS` (5 seconds by
default, at most 60) when the notice reached anyone and does not wait for
replies. A notice that cannot be sent does not stop the close. If the close
then fails, the same members are told the room was not closed and why.

It then sets every worker record whose
folder resolves to the room to stopped and waits up to 30 seconds for their
processes to end. Stopping is the only part that can fail, so nothing is
removed before it has succeeded: a worker that does not stop leaves the room,
its members and its records as they were, and the refusal names it. The
room's side is then one write: the other members leave and the room is
archived or deleted, or nothing changes. It runs under the server's write
lock, taken first as archive and delete do, with the stopped records checked
under that lock. The records live in the server's own database, so clearing
them is a separate step after the room has closed. If it fails, the answer
carries a `note` naming the record left behind and the command that removes
it, and the member's result reads `stopped, record left behind`.
Delete discards the room's open goals and blockers and says so
first; archive keeps them and is refused while a blocker is open. Keeper
records, workers in other rooms and folder files are never touched. A running
worker cannot be stopped while the rooms server is down, so both entries are
disabled with that reason. The answer lists each member with `stopped and
removed` or `removed from the room`, and `told`: `told`, `notice queued` or
`not reached`.

Chat reads the same menu: `/archive`, `/delete` and a room's actions in
`/rooms` open **Close room** and **Delete room** with the same confirmation,
and print one line when it is done.

`room.delete` and `room.archive` remain for an already empty room. Delete
confirms the room name, removes its room history and leaves the folder alone.
It is refused until memberships, worker records, open goals and open blockers
are cleared. A room's observer does not count as a member. An ended local
worker can leave an enrollment behind after Remove. That enrollment does not
block Delete once the portal confirms the exact process is gone and no worker
records still route to the room.

Archive is reversible. The room leaves the
active fleet and appears under **Archived**. `room.archive` is refused while
members, open blockers, a shutdown or move in progress, or running, paused
or held workers remain. A stopped, unheld worker record may remain. Archive
keeps the room's history, open goals and keeper assignment, stops its keeper
notices while archived, and exempts it from idle-room expiry. Restore from the
Archived group, run `rooms restore <room>`, or explicitly join or bring up the
room. Read-only views and background workers do not restore it.

To rehearse Close room and Restore, use
`scripts/try-pr <PR>@<full-SHA> portal-archive --no-chat`. Use Lens with
`PORTAL_E2E_THEME=lens`. With `PORTAL_MANAGEMENT_VERIFY=1` the scenario
checks the real scratch portal and daemon, consumes the private launch file
and exits without a browser.

For the terminal menus, use
`scripts/try-pr <PR>@<full-SHA> room-archive` in a terminal. In chat,
`/rooms` has a separate Archived group, `m` opens the selected room's
actions, `/who actions` shows member and worker actions, and
`/keeper actions` offers Unassign for the current room.

To rehearse this flow without touching live rooms, run
`scripts/try-pr <PR>@<full-SHA> portal-management --no-chat`. Set
`PORTAL_E2E_THEME=lens` to rehearse the same actions in Lens. Set
`PORTAL_MANAGEMENT_VERIFY=1` to check the complete flow through the scratch
portal and daemon without opening a browser. This mode consumes the launch
file and exits when the checks finish.

### Release rehearsal

Run `scripts/try-pr <PR>@<full-SHA> portal-e2e --no-chat` in a terminal. It starts
a real daemon with two disposable fake ACP workers and a local keeper inbox
under a separate scratch home, state directory and sockets. Open the printed
private launch file within 60 seconds. The scenario prints the messages and
lifecycle steps, a mouse or trackpad check for assigning a room onto a
reachable keeper ring in Orrery, and what must change on screen. The fake ACP
executable is pinned, and the worker search path excludes installed harnesses.
No model account is required.

Use `PORTAL_E2E_THEME=lens` before the same command to rehearse with Lens when
that theme is included in the pinned build. Stop the scenario with Ctrl+C; it
stops the scratch portal, daemon and keeper. Do not point the rehearsal at a
live profile. The keeper's real browser acceptance and the operator's
release approval are still separate steps.

## 8. Decisions made

- The portal is a command the operator starts (`rooms portal`), not part of the server daemon.
- Built-in themes only at first. An operator's own theme folder comes after the contract has settled.
- Actions in the first version: answer a blocker, send a message, assign a keeper, confirm or close a goal, resume a worker; restart, pause and stop behind a confirmation. Taking a room down, kicking a member and saved-set changes stay on the command line.
- The portal joins a room as an observer the first time the operator writes to it, and shows as one more console there.
- A worker's raw turn output is not in the first version.
- Local browser only. No use through a forwarded port in the first version.
- The default theme is the orbital one: rooms on their keepers' orbits, a room opening into a focus layer with its members around it and a spoke to the stick holder, the sidebar kept. It has one look, with a subtle mushroom treatment always on and no setting for it. Light or dark follows the system's colour-scheme preference; a theme stores nothing.
- The second theme is a text theme, with no orbital elements.
- Members are named by harness, as set out under "What every theme must do".

## 9. Open questions

- **Polling cost with many rooms.** Rebuilding parts of the model every two seconds is cheap for tens of rooms. It has not been measured for hundreds. P1's test should include a profile of that size.
- **The five-state rule.** Folding membership, liveness and worker status into five states will have edge cases, for example an agent that is both idle and holding the stick, or a pane agent with no worker. The P1 rule above documents how these cases map to the five values.
- **Browser behaviour of the private launch page.** Opening a local file that then loads a 127.0.0.1 address should work in current browsers, but it has not been tried. If a browser blocks it, the fallback is a one-time address that is exchanged for the token on first load.
- **The observer membership.** It makes the portal visible in each room it writes to. If that is unwanted, the alternative is a new non-member way for the operator to send a message, which is a change to the room rules and bigger than it sounds.
- **Whether themes will really share one contract.** The mockups were drawn against invented data. P4 and P5 are the proof; if the second theme forces changes to the model, the contract was drawn too narrowly and should be widened then, before a third theme exists.

When a worker completed its startup prompt but could not join because its room was down, the needs list offers **Bring room up**. Confirm to reopen the room and queue a restart of that worker in the same session. The portal does not install a service, start a fresh conversation, or retry a rejected or uncertain startup prompt. In a terminal run `tt room up <worker>`, or open the room in chat and run `/up <worker>`.
