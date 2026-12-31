# Changelog

All notable changes to `talking-stick` are recorded here. Per-version release
notes (with verification commands and the full motivation for each item) live
in [`docs/releases/`](docs/releases/).

The project follows a loose [Keep a Changelog](https://keepachangelog.com/) style.
Versioning is [SemVer](https://semver.org/). The historical alpha releases could
make protocol-level breaking changes across alpha bumps; any future breaking
changes will be called out under **Breaking changes**.

## Unreleased

## [0.53.0] — 2026-12-31

Full notes: [`docs/releases/0.53.0.md`](docs/releases/0.53.0.md).

### Added

- Keepers can coordinate typed cross-room dependencies across local rooms with `tt dep` (`request`, `list`, `show`, `note`, `accept`, `decline`, `verify`, `clear`, `cancel`) and chat `/dep`, `/goals`, and `/blockers` links without crossing room write boundaries.
- Operators can connect a native Claude or Codex keeper to an external Canopy mailbox with `tt keeper canopy` (`binding`, `sync`, `rebind`, `inbox`, `artifact`, `reply`, `reply-file`) and `/keeper canopy` for native keeper mail and size-limited attachments, encrypted in the local cache only (exiting 78 on 401 for supervisors; private field test, no standalone Canopy service is published or bundled).
- `tt room replies` shows how long an unanswered request has waited for a receipt from its current recipient.
- `tt msg handoff <request-id> --to <agent>` moves a visitor's or keeper's request that is still waiting behind a busy member's turn. It keeps the request ID and refuses once the first member may have received it, so only one member gets the work.
- `tt goal follow <G<N>> <request-id>` ties a room goal to the keeper request it came from. If that keeper hears nothing for 45 minutes, the next envelope its worker receives asks for a short report on anything that merged, missed its target or is blocked. It never wakes anyone by itself and forwards no transcripts.
- Server status and the portal snapshot say where each returning worker is (`worker.recovery`): waiting its turn and how many start before it, starting, trying again and why, or blocked with the fix, and whether it reopens the same conversation.

### Changed

- After a restart the server brings back keepers first, then workers with unread room messages, then the rest. It still starts one at a time.
- Working room and member rings animate in Orrery, and headless macOS keeper approvals route to visible Chrome matching Orrery.

### Fixed

- Building a source checkout no longer takes `tt` away while it compiles, which broke commands and hooks for several seconds. Each build is made separately, with its themes, checked, and switched to in one step. Running processes keep the build they started with, and `npm run build -- --rollback` goes back to the previous one.
- Daemon process probes run asynchronously off the synchronous tick loop, and wedged worker probes and maintenance sweeps are bounded.
- A slow worker start no longer leaves the next worker waiting for the regular server poll or lets two starts share one recovery slot.
- The rooms server no longer runs `git` for every worker in every room when it checks for idle rooms. On a busy machine that kept senders waiting past their limit, so messages that had arrived were shown as uncertain.
- A message whose sender stopped waiting is shown as queued once the server finds it in its own journal. It is never sent again, and stays uncertain when there is no such record.
- After a host reboot or power loss on macOS or Linux, a worker whose start was interrupted resumes its saved conversation instead of staying held, and an emptied, half-replaced or unverifiable server lock from the earlier boot no longer stops the server from starting. Stopped and paused workers stay as they were.
- Workers stuck in `starting` without a recorded PID recover cleanly (preserving original SQLite errors on rollback failure and allowing removal of stopped workers whose last start never saved a PID, while a surviving child whose PID write failed stays held until recorded or gone), and process identity checks stay consistent across caller timezones.
- Keeper notices and replies stay pending and retry with bounded backoff when a sandboxed sender cannot verify the keeper process (reporting unverifiable vs mismatched keepers separately), rejected recovery dispatches log sanitized summaries without halting other deliveries, Claude keeper replies keep arriving after process restarts, and keeper messages deliver directly while clearing fully acknowledged Codex batches.
- After a restart, a message its worker had acknowledged shows as "received, turn cut short" instead of "uncertain", manual acknowledgement reminders record as reminders rather than instructions so they no longer clear a cut-short turn notice, and a Codex keeper's reply stops showing `codex_turn_start_unconfirmed` once the keeper acknowledges it.
- A busy Antigravity worker sees waiting room messages between the steps of its current turn instead of only after the turn ends, so a liaison in a long turn no longer leaves requests unread for an hour. It works through the installed Antigravity hook. Each message keeps its original delivery token, and one the worker acknowledges is not sent again at the end of the turn.
- A busy Claude worker sees waiting room messages after its next tool call instead of only after the turn ends. It uses the interrupt hook that is already installed, and follows the same token, repeat and acknowledgement rules.
- Claude Code's interrupt hook loads only what it needs, so a pending interrupt or room message no longer adds a full `tt` start to each tool call.
- Time the computer spent asleep no longer counts as worker silence. After waking, workers get two minutes to carry on before a stalled model, long tool, waiting message or idle room is reported, and a healthy turn is no longer interrupted by `auto_interrupt_stalled`.
- Portal actions stay non-blocking without subprocess fan-out in fleet snapshots, focused Settings controls stay connected during message bursts, drafts persist across reloads, mid-flight Settings batches reconcile safely without blind replay, and Orrery room switches reduce forced layouts while keeping compose auto-grow accurate across panel resizes.
- Orrery shows recovering seats with queue position, rejoining status, and overdue attention instead of alarming `Unlinked` labels while keeping genuine orphans, stopped workers, and authorized controls distinct.
- The portal stops reporting a lost member once its worker's next session has joined the room, the same session is back under another name, or someone stopped or removed its worker. The member stays in the room, marked with what happened, and is not counted as lost. Every other loss is still reported.
- In Orrery, the model picker scrolls only the model list so effort controls stay visible without scrolling (with outer-popover fallback scrolling only if fixed controls exceed a short viewport), wraps readable model labels in choices, triggers, and Settings, keeps distinguishing suffixes on long map pills while shortening the prefix, distinguishes unknown from unsupported effort, disables effort while a model switch is pending, and flags incompatible staged effort in Settings without submitting invalid previews.

## [0.52.0] — 2026-12-15

Full notes: [`docs/releases/0.52.0.md`](docs/releases/0.52.0.md).

### Added

- Operators can turn remote control on or off for eligible Claude keepers in the CLI, chat, or portal. A changed keeper session invalidates a pending change.

- Private Codex keepers can run through the rooms server. Operators can sign in to the private keeper profile with `tt keeper sign-in <alias>` from an operator terminal and optionally choose the keeper's starting model.

- A busy room worker that spends five minutes in the model phase without progress sends one keeper notice. Operators can opt into one bounded same-session interrupt with `tt server stall-interrupt <worker> on`. Automatic interruption is off by default. The server does not automatically restart or replay the turn.

- Operators can inspect and change the model of managed Codex, Claude, OpenCode, Grok and Antigravity workers and keepers on macOS and Linux. `tt server model <worker>` shows the thread, last-turn and configured models and the live model list. `tt server model <worker> <model>|--default|--cancel [--mode next-turn|restart|fresh] [--yes]` queues, resets or cancels a switch. `restart` and `fresh` need `--yes`, and `fresh` starts a new conversation. Claude, Grok and Antigravity can switch a running session **Now**. Codex switches on the next turn. OpenCode takes `provider/model` with the default variant, and a live switch is limited to providers allowed by the worker's OAuth subscription policy.
- `tt server models <worker>` and `tt server models --harness H` show each session's model, effort, pins and live catalog, and preview a change with `--model`, `--effort`, `--reset-model`, `--reset-effort` and `--except`. From an operator shell, `--confirm ID` queues the previewed plan once, `--result ID` shows its progress, and repeating the original scope and settings with `--retry OLD` previews failed targets (confirmed by repeating that preview with `--retry OLD --confirm NEW`). Plans never restart workers or create sessions. `tt server models <worker> --refresh-catalog` reloads a worker's model list without sending a prompt: Codex reloads live (fenced by session/account, distinguishing reload failures from empty catalogs and giving reloads time to verify the account while keeping prior choices), and other harnesses need a separately confirmed restart in the same conversation. `tt server models` reports catalog status, missing pins and read-only settings.
- In `tt chat`, `/model` takes the same options as `tt server models`, and Tab completes workers, harnesses, models and effort values. In Orrery, Focus seats, **Members** rows and keeper headers provide catalog-driven inline **Model choices** (with effort slider, read-only unknown settings, missing-pin status, cancel, revert, catalog refresh and restart confirmation) and in-place multi-select room role popovers (with **Visual Designer**, custom roles, distinct **None** vs **Inherit**, stale drift refusal and **Undo**). A top-gear **Settings** grid groups sessions by harness across rooms with **Harness/Room**, **Roles**, **Model**, **Effort** and **Session** columns, **Edit room default**, live preview/impact, staged catalog-drift rejection, explicit restart confirmation and partial-failure retry. Changing models or roles in the portal is operator-only.
- `/invite <harness>` in `tt chat` accepts `--model`, `--headless`, `--pane` and `--restricted`. Headless Grok workers can be invited with `--model`. Antigravity still rejects `--model` when the worker is added, and its model is switched after it starts.
- `tt server` checks open rooms whose open goals have made no progress for 15 minutes and wakes the current liaison. After another 15 minutes without progress, or with no liaison or a failed wake, it escalates once to the room's keeper. `tt room idle-wait --episode <key> --goals <G1,...> --blockers <B1,...> <reason>` records that open goals are waiting on unchanged human decisions, so rechecks stay quiet. Chat, `/goals` and `tt room brief` show the wait.
- A blocker left open for 15 minutes triggers one combined recheck to the room's keeper, and `tt keeper inbox` lists overdue open blockers. Blocker lists in chat and the CLI show each blocker's age and state. After asking the operator, a keeper or the operator can defer reminders with `tt blocker wait <B<N>> --until <duration|ISO> --asked-operator "<reason>"` or `/blockers wait`. The blocker stays open, and the reason is visible only to the operator shell and the designated keeper.
- `tt keeper inbox [--limit N] [--timeout S] [--json]` reads the registered keeper session's unacknowledged notices and visitor replies, and reports remaining delivery gaps per room. `/keeper inbox` in chat explains routing and acknowledgement.
- `tt room detach <room> <agent_id> [--confirm TOKEN]` (documented in `tt room --help`), and **Detach from room** in chat and the portal, remove a managed member whose worker belongs to another active room from this room only. The worker keeps running in its own room. A confirmed `tt room archive` or portal **Close room** detaches such members. `tt room remove` and **Delete room** refuse while one is attached.
- The operator can move a keeper's map patch with **Place patch** in Orrery or `/keeper place <alias> <x> <y>` in chat. `/keeper place` alone lists patches. Spots that overlap other patches or rooms, and stale maps, are refused.
- The Orrery top bar has **Messages**, a paged history of confirmed keeper-to-room exchanges, including cross-group asks and replies, with delivery and acknowledgement badges. Live packets on the map can be hovered, focused or tapped for detail. Private operator conversations are excluded.
- Orrery conversations page with **Older** and **Newer**, keep the reading position during live updates, and recover a gap after a reconnect with **History incomplete · Retry**. Messages and code blocks have **Copy**.
- An optional **Visual Designer** room role (`visual-designer`) covers visual hierarchy, layout, typography, colour, iconography and accessible responsive states. It has no default assignment and adds no stage or write authority.
- Managed Antigravity and Grok workers can read pending messages at a safe break with `tt events --read --after N --json`. A read counts only when its complete tool result is observed.

### Changed

- Orrery’s **Add member** opens a compact picker with available harnesses, permission options and one explicit **Start** action. The picker fits narrow panels and Escape returns focus to **Add member**.

- The Orrery map is a dark **Regions** map. Each keeper's rooms sit in a persistent region, unassigned rooms are under **No keeper**, and positions survive reloads. The map has zoom and fit controls, keyboard and drag panning, **Find room**, and a chooser for overlapping rooms. Opening a room shows Focus on every screen size, Map and Focus animate as one camera, and returning to the Map restores its position. The light colour scheme is removed.
- The Orrery room panel uses a compact two-row header (~80px): row one holds the room name (deduplicated when it matches the keeper name, with an accessible keeper link), **Following**/**↓ Latest**, **Expand**/**Restore**, **Map**, **⋯** and **×**; row two pins **Goals**, **Needs you**/**Notices** and **Members** badges with counts plus contextual **Hide**. Each badge opens one bounded flyover overlay above mounted Chat (remaining visible over expanded Chat too) with zero chat reflow: a single open goal opens directly, multiple goals show compact rows with sticky **← All goals** restoring row focus and scroll, criteria fold under **Done when**, **Resolve…** is separate with explicit outcome and evidence, and informational notices are separated from actionable decisions. Escape dismisses one innermost visible layer without losing drafts or leaving room chat (explicit **Map** or **×** leaves; **Back** exits attention visits). Opening or reopening a room enables **Following** at the latest message and keeps it across resize/reflow; clicking a harness highlights it without obstructing Chat; unlinked/waiting workers are labelled truthfully.
- The Orrery global attention dock uses a compact chevron toggle beside its heading and renders full blocker bodies inline (deduplicating only an exact matching first line) with no secondary **Show more**. Room, keeper and blocker-reply composers widen to autogrow cleanly (`Enter` sends, `Shift+Enter` adds a line, IME guarded) and clear the submitted draft immediately while preserving newer typing and exact-request retry/restore (**Check conversation** for unconfirmed/expired outcomes; **Not sent** + **Retry** only for definitive refusals; non-destructive **Restore** disabled while a draft is non-empty).
- Orrery Focus seats show an activity icon and elapsed time instead of floating captions. **Members** shows each room's roster and activity, numbered alerts open pending decisions, and **Keep** on a blocker acknowledges it for review.
- Moving a keeper in `tt chat` (`/keeper set`, `/keeper clear` or Unassign) or in Orrery (**Move to keeper**) first shows a preview of pending deliveries that will fail and in-flight deliveries that stay with the previous keeper. Press `y` or **Confirm move** to apply it. A move is rejected if the keeper or its pending deliveries changed since the preview.
- The server names each new managed Codex chat after its worker ID, or its keeper alias, before the first prompt. The queued Codex keeper wake prompt is shorter and marked `[shrooms]`.
- The `rooms-keeper` skill explains why a Codex keeper open in a terminal is locked in the ChatGPT desktop app, and how to move it there without losing its conversation or rooms.

### Fixed

- The portal can request a graceful **Stop room** using the single-room shutdown path.
- ACP prompt rejections appear in worker status and chat. Workers held for provider exhaustion expose the hold and its recovery path.
- Room sends appear as one transcript row, matched by request identity even if the message arrives before the response. Unconfirmed sends can be checked or restored without discarding newer typing or posting duplicate messages.
- Orrery Settings previews and queues model changes in bounded batches, coalesces shared workers, and shows per-target progress across close, reopen and reload. Busy workers can wait for idle, and uncertain admissions are checked by their original operation ID. Restart-required changes still need separate confirmation.
- Scheduled model catalog refreshes are staggered and transient failures retry with backoff. Orrery Settings preserves staged edits during catalog failures and refreshes, and shows the target and timing of pending changes.
- A worker that already joined its room on the current generation survives a bootstrap turn-start timeout without replaying its input. A failed bootstrap reports the failed step, and `tt room brief` identifies held local workers.
- Orrery uses one room model selector in **Members**. Outside click and Escape dismiss the top menu without leaving the room or losing a draft. An uncertain model Apply can be checked by its original confirmation.
- Orrery's collapsed Sessions and Empty rooms tray shows unattached sessions as read-only inventory. Empty unassigned rooms stay available through Find or the tray, while deliberate keeper-free rooms stay on the map.
- Working room rings pulse gently on the overview and stay steadily brighter under reduced motion. Idle and held rooms remain static.

- An accepted operator restart can proceed after an unfinished bootstrap on the old generation. The portal shows stopping, starting and rejoining, then reports a stalled restart or a replacement hold when applicable.
- Lens adds catalog-driven model and effort controls for managed workers, including preview, pending status, cancellation, and catalog refresh.
- Orrery keeps room actions and Send reachable in narrow panels. Model choices for busy Codex and Claude workers can queue when the catalog permits it, and pending targets and timings appear above the choice list.
- Detaching a foreign-hosted member now works when the same live worker is visiting several rooms and its owner room is unambiguous. Closing a visited room preserves its history and leaves the worker running in its owner room.
- Commands that read bodies from `--stdin` refuse conflicting inline text before doing any work. For multiple message recipients, use one comma-separated argument, such as `tt msg send codex,grok --stdin`.
- A Codex keeper inbox acknowledgement stops redundant starts. The keeper picker and CLI explain how to recover an unreachable Codex keeper registration.
- The designated keeper can inspect and record manual review of an eligible failed legacy goal notice with `tt keeper notice <seq>` or `/keeper notice <seq>`. The failed delivery remains in history.

- Keeper notices and replies that were not sent are re-sent after a keeper's host process changes in the same session, including a Codex process change on the same thread. Deliveries that failed before this release are not re-sent automatically.
- When a managed headless worker refuses a stale delivery batch, unread room messages outside any open batch are delivered once the worker is idle.
- `tt msg send` and `tt status` report when a queued Codex turn has started and is awaiting acknowledgement, and turns Codex starts on its own are matched to their delivery.
- `/who` and the Orrery queue count only undelivered messages and mark unknown receipt or delivery on idle.
- A worker held because its configured model is unavailable is labelled `held: configured model unavailable` in room notices and keeper digests, with recovery steps instead of removal.
- Idle and overdue-blocker checks restart their interval after a room is reopened, resumed, restored or moved, and stay quiet on both ends of a move until it finishes.
- In Orrery, `/invite <harness>` opens the invite picker instead of inviting straight away, and `/kick` opens the removal confirmation with Cancel focused. Escape closes the snippet dialog, touch gestures and pinch keep the patch and camera state, stale room history responses cannot clobber a newer room load, and sheet headers and badges keep focus and hover across live updates.

## [0.51.7] — 2026-12-11

Full notes: [`docs/releases/0.51.7.md`](docs/releases/0.51.7.md).

### Added

- `tt chat` and the Orrery composer show the UTF-8 byte count of a draft as it nears the 4,096-byte message limit. Over the limit, Send is blocked and the draft stays editable with its original recipient. Nothing is truncated or split, and the count excludes the routing prefix.

### Changed

- The room tab in `/roles` shows persistent room-harness roles and exact-session overrides as separate rows. A room assignment keeps applying when a harness rejoins under a new session ID. Press `s` to show live session rows. Assignments for sessions that have gone are marked as gone and can be removed with `r` and Enter. Text and JSON listings flag them, and agent instructions and role notices leave them out.
- Orrery dialogs, menus, buttons and the composer use consistent radii, control heights, tonal surfaces and keyboard focus. The updated controls use hover styling on hover-capable fine pointers. With reduced motion enabled, popovers fade in and orbits move without a transition. Map orbits, room and member dials, and spacing are unchanged.

### Fixed

- `tt up` confirms an Antigravity pane's join while its Herdr start call is still pending. A confirmed join is kept if the start later times out or reports ambiguous readiness, and no second session is started. Without proof, the report still tells apart no member, another session, and a different process.
- For a headless worker held because sign-in is missing or the authentication mode is unsupported, chat, worker status and keeper notices explain how to sign in and then resume that worker. When the portal offers the action, it reads ‘Resume after signing in’. Transient startup failures that exhaust their retries still show ‘Resume’.
- The portal's room snapshot includes the message byte limit, so the browser composer can warn and disable Send.

## [0.51.6] — 2026-12-10

Full notes: [`docs/releases/0.51.6.md`](docs/releases/0.51.6.md).

### Changed

- `tt up` opens chat in the calling pane as soon as the agent panes exist, instead of waiting for every agent start to return. Start results and launch failures appear in chat as they arrive. Room-wide operator messages written after the panes are ready remain available to the newly started harness when it checks in. Directed messages are not replayed to additional recipients. `--timeout`, `--json`, a pipe, a harness shell, `--new-tab` and `--new-workspace` still wait for the starts before finishing.
- The `tt chat` footer spells out each member's state (active, standby, away, idle, unreachable, lost) in words, so it reads without colour or a glyph key. The stick holder and next member stay first, and `+N` still opens `/who`.
- `/goals` in `tt chat` opens the list and the selected goal under a faint labelled rule, such as `─ Goals · 2 open · ○ open · ✓ done … ─` and `─ G29 · ○ open · details ─`. The list and the reader share one height, so the rule stays on the same row through Enter, Esc and refreshes, and the drawer no longer looks as if it closed into the transcript.

### Fixed

- Launch catch-up and native wake delivery preserve message recipient scope.
- Chat distinguishes different sessions of the same harness in membership history, so kicking one and later losing another no longer looks like the same session left twice. Live roster names and mention routing are unchanged.
- A live member between parked waits, or one that reads through a harness hook, has messages held for the next check-in and reports `pending`. A live member nothing can wake that has never checked in is labeled `unreachable` in the footer, and `/who` explains the remedy. The `!` marker is in the message header, not the footer, and changes when a receipt arrives. Sending to a member whose process has ended can also report `unreachable`. Room state reports `wakeable` and `checks_in` for current members.
- Headless Codex workers can resolve the native binary through a minimal shell wrapper such as the Arch `openai-codex` package wrapper, without running the wrapper. Shrooms requires explicit argument forwarding and accepts the package’s optional update-notice setting. Wrappers with other fixed arguments, settings, or shell logic are skipped in favour of the next `PATH` entry.
- The shipped rooms skills now explain how to track, verify, and close goals with evidence, distinguish partial work from completion, and correctly describe which items can need review after a room resumes.

## [0.51.5] — 2026-12-08

Full notes: [`docs/releases/0.51.5.md`](docs/releases/0.51.5.md).

### Added

- `/goals` in `tt chat` opens a goals panel instead of printing every goal into the scrollback. Open goals come first and closed goals fold under `▸ N closed` (`/goals all` opens them unfolded). Status glyphs (○ open, ✓ done, ✗ failed, – withdrawn) pair with status styling and a legend that also works under `NO_COLOR=1`. Arrow keys move, Enter opens the full brief, done-when, author, closure evidence, linked blockers and PR links, and Esc returns from the reader to the list, then closes the panel without leaving text behind. `a` adds a goal and `e` edits one in `$VISUAL` or `$EDITOR`. `c` then `d`, `f` or `w` puts `/goals close G<N> <outcome> ` in the composer for the evidence. Without a terminal, `/goals` still prints text.
- `tt goal edit G<N> [<brief> | --stdin] [--done-when …]` changes an open room goal's brief, its done-when, or both. Room members, the operator and the designated keeper can edit. Each change records one `goal_updated` event that keeps the previous text, shows in chat, room briefs and `tt events`, and wakes no one. An edit that changes nothing records nothing. If someone changes the goal while you have it open in the chat panel's editor, the save is refused with `goal_changed` instead of overwriting the newer text. Closed goals and set goals cannot be edited.

## [0.51.4] — 2026-12-08

Full notes: [`docs/releases/0.51.4.md`](docs/releases/0.51.4.md).

### Added

- `/blockers confirm all` in chat and `tt blocker confirm all` keep every flagged blocker open in one step, with no need to type IDs. `/goals confirm all` and `tt goal confirm all` are accepted and report that there is nothing to confirm.

### Changed

- On a supported macOS source checkout with the rooms service installed from that same checkout, Orrery quietly checks for updates and only shows an update button when an eligible update is available. The button asks what changes before building, installing, and restarting the rooms server and portal. If the workers that would be interrupted change, Orrery asks again before restarting. Restarting just the portal now asks for confirmation, and the version and commit moved to a small label in the bottom-left corner.
- The `tt chat` footer leads with the stick holder, the next member and the roster state, so a crowded room stays readable at narrow widths. Routine states use one-cell symbols; `/who` spells them out with a legend. With mouse reporting on, clicking `+N` opens the same roster and leaves your draft alone. The keeper moves beside the room path above the input, home paths show as `~`, and the blocker-review count leaves the footer (`/blockers` completion still shows pending reviews).

### Fixed

- Resuming a room no longer flags its goals for review. Goals keep their recorded open or done state. Only blockers with a pending decision can need review, and a confirmation now survives later resumes. Chat shows a short `/blockers` notice only when a resume newly flags something, instead of repeating the list.
- An `antigravity` role default, such as architect, applies again to Antigravity members, whose IDs start with `agy:`. Role defaults, room overrides, the role editor and instruction lookup treat `agy` and `antigravity` as one harness. A saved legacy `agy` setting still reads, `antigravity` wins if both exist, and editing or clearing the setting removes the alias. Overrides on one exact agent session, including an explicit no-role, stay with that session.

## [0.51.3] — 2026-12-08

Full notes: [`docs/releases/0.51.3.md`](docs/releases/0.51.3.md).

### Added

- Before an unacknowledged profile starts headless members with full access, interactive CLI launches and the portal ask once. The prompt explains that members can use tools without asking you and points to restricted mode. Only accepting saves the acknowledgment for the profile. An eligible multi-room launch asks once before saving the set or starting its rooms. Non-interactive CLI launches, including redirected streams and `--json`, do not prompt. They continue with a notice on stderr until the profile is acknowledged. `tt chat` shows a notice for its launch commands. Restricted launches and keeper defaults are unchanged.

### Changed

- **Close room** in the portal, `/archive` in chat and `tt room archive` now keep a room's server workers instead of removing them. The workers are still told and stopped and their members still leave the room, but each record stays with the archived room, stopped. After **Restore** the room's menu lists them: a worker that had run offers **Start fresh**, because its conversation ended when it left the room, and one that never ran offers **Start**. The portal and `tt server resume`/`tt server restart` refuse to start these workers until the room is restored. **Delete room** still removes the workers, and **Delete** on an archived room now removes the workers it kept in the same confirmed step, which names them; that confirmation stops working once the room is restored.
- Orrery’s focused room view puts the stick cue on the holder’s orb, with a ring, spoke and `stick` label. If the holder has no orb, the core can name the holder instead. Open blockers and held workers take priority in the core status. Working and lost orbs show elapsed time when available. The core shows the room name and plain keeper label with a state dot, and normally shows a member count when there is no higher-priority status.
- Orrery's keeper **Conversation** panel includes a quiet note stating that it shows messages sent to the keeper's inbox and replies, while chat typed directly in the keeper's desktop or Remote Control session stays there.
- The room and keeper conversations in Orrery are easier to read. Messages are formatted: lists, inline code, code blocks, bold, italic, links and headings are drawn as such, and anything else in a message, including HTML, stays plain text. Each sender has a colour on its name and on a bar beside its messages, the same per harness as in `tt chat`, and an `@mention` of a room member takes that member's colour. Your own messages stay filled without a colour bar. Messages are set further apart and their times are quieter. The side sheet can be made wider or narrower by dragging its left edge or with the arrow keys while the edge is focused; the width is kept for the tab.

### Fixed

- Scratch try scenarios that open Chrome pass `--use-mock-keychain` and `--password-store=basic`, and keep the browser profile inside the scratch directory. The interactive keeper-approval prompts do this with a headed scratch Chrome instead of the default browser. A scratch `HOME` has no "Chrome Safe Storage" keychain entry, and macOS was asking for one on every launch.

## [0.51.2] — 2026-12-07

Full notes: [`docs/releases/0.51.2.md`](docs/releases/0.51.2.md).

### Fixed

- **Idle `tt chat` uses less CPU, and typing stays responsive.** Periodic room reads no longer run cleanup that can scan message history for attachments. Worker refreshes batch membership lookups, check each room’s member liveness once per pass, and skip redundant polls. Chat caches Git path resolution by folder and refreshes it when a repository or room boundary changes or the cache ages out. Two new indexes speed up room reconfirmation and read-horizon lookups. In one 34-worker scratch test with 40,000 messages, idle chat CPU dropped from 81.6% to 0.9% of one core. All four baseline keystrokes hit the 1-second timeout. After the fix, all four echoed within 3 ms.

## [0.51.1] — 2026-12-07

Full notes: [`docs/releases/0.51.1.md`](docs/releases/0.51.1.md).

### Fixed

- **The agent holding the stick stays on screen.** In 0.51.0, the portal hid an agent whose turn guardian marked it as `human_guardian`. The room core still named the stick holder, but its orb was missing and room counts omitted it. The portal now keeps that agent visible and counted while still excluding human operators.

## [0.51.0] — 2026-12-07

Full notes: [`docs/releases/0.51.0.md`](docs/releases/0.51.0.md).

Start rooms and Claude keepers from Orrery, talk privately to the room's keeper, and manage members and whole rooms without a trip to the terminal. Headless delivery recovery now makes a missed acknowledgement visible and actionable.

### Added

- The portal can open a room that was shut down with `rooms down`: the room's menu offers **Reopen room**, which asks first and starts no members. A down room's **Add member** choices and its sheet now say to reopen it first.
- A stopped worker in an open room can be started from its menu in the portal. **Start** resumes a worker the operator stopped, on its saved conversation. A worker that stopped when it left its room, as in `rooms down`, shows **Start fresh** instead, which asks first and begins a new conversation, because the earlier one ended with the membership. Both are off while the room is down.
- `tt keeper start <alias>` starts a keeper on the rooms server: a headless Claude Code session that registers itself, with nothing to type. The server restarts it in the same session, and `tt keeper restart <alias>` and `tt keeper stop <alias>` restart it or end it and remove its inbox. It is restricted by default (it runs `rooms` commands and reads files; other tool requests are declined and listed by `tt server approvals`); `--full` lets it use tools without asking. The session appears in Claude's session list on your other devices as `keeper <alias>` through Remote Control, and `tt keeper list` shows `server-run` with the link; `--no-remote` leaves that off. In chat, use `/keeper start <alias>`, `/keeper stop <alias>` and `/keeper restart <alias>`. `tt keeper open` and the portal's desktop route are unchanged.
- **New keeper** in the portal now offers **Start**, which runs the keeper on the rooms server, ahead of the desktop apps. Tick **Full access** first to let it use tools without asking. The keeper is listed as not registered yet until it registers, then shows a server-run line with its state, access and Remote Control, and an **Open in Claude** link. **Restart** and **Remove keeper** are in the keeper's menu. **Start** is greyed out with the reason when the server is not running.
- **Remove keeper** in a keeper's menu in the portal removes any keeper after one confirmation that says what happens: its rooms move to No keeper; a keeper the server runs is stopped and its entry stays in Claude's session list; a keeper in a desktop app is unregistered and its session stays open. The keeper's sheet closes when the keeper goes.
- **Rename** in a keeper's menu in the portal, `tt keeper rename <alias> <new-alias>` and `/keeper rename` in chat rename a keeper. Its rooms, saved sets and conversation carry over and its session is told the new name. A server-run keeper keeps running, and its entry in Claude's session list is retitled in place; if Claude does not take the title, the keeper list and the portal say which title is still shown there. A keeper in a desktop app keeps the title its session has in that app.
- The portal shows a keeper's state as a mark under its name instead of a line of words: a dot coloured like a member's, ringed when the server runs the keeper, with a lock when it is restricted. The words are the dot's tooltip and accessible name. The keeper sheet no longer repeats the rooms the map already shows.
- Added the manifest-declared portal folders read endpoint (`GET /api/v1/folders`, `optional.data: ["folders"]`), the `room.start` portal action (reusing `tt up --headless` with HOME-bounded folder validation, single-level folder creation, existing/archived room reuse, server-down guards, and inbox-fenced optional keeper assignment), `/rooms start <path> [--agents ...] [--keeper ...] [--create] [--restricted]` in `tt chat`, and Orrery's dashed **+** orbital slot on every keeper ring and **No keeper** with its lean inline Start room card (folder typeahead, explicit single-level folder creation showing the full path, saved default agent toggles with one-line Restricted when it fits and explicit access summary, keeper choice, and in-place slot-to-orb transition).
- **Close room** and **Delete room** in a room's menu in the portal close a whole room in one step. The confirmation says what will happen: running workers are told, then stopped and removed with any work in progress interrupted; other members are told and removed from the room; members that have already ended are only cleared away. Close room archives the room, so **Restore** brings it back; Delete room removes its messages, notes, goals and blockers for good. Members get a few seconds after being told. If a worker does not stop, the room is left open and nothing is removed. Folder files, keepers and workers in other rooms are never touched. In chat, `/archive`, `/delete` and a room's actions in `/rooms` open the same two entries with the same confirmation.
- The portal header shows the build the portal is running, and **Restart portal** starts it again from the build on disk without a trip to the terminal. The address and session are kept, so the open page reconnects by itself and loads the new build's page with the same room open. When a different build has landed on disk the button names it. Rooms, workers and the rooms server are not touched. `npm run build` now writes `dist/build.json` (version, commit, build time), which is how a running portal knows a newer build is there.
- **Update** in the portal header updates shrooms from its own checkout without a terminal step, where the rooms server is the macOS service installed from that checkout. Check fetches and refuses anything but a clean main branch that can fast-forward. Build makes the new commit's build apart from the running one and shows its output; a failed build leaves the running version untouched. Install and restart asks once, naming the workers that are mid-turn, then moves the checkout forward, restarts the rooms server and, once it reports the new build, the portal. If the server does not come back on the new build, the earlier one is put back and restarted. `rooms server status` (also as `update` in `--json`) and `/who` in chat show the build the server runs and how the last update went; the update itself is started only from the portal.
- Orrery shows which rooms are working at a glance. Working arcs pulse subtly, held and quiet rooms stay still, and reduced-motion mode uses a brighter static arc.
- In Orrery's needs dock, a held delivery shows an unbroken `tt server steer` remedy and, with the updated server, a confirmed **Send ack reminder…** action. It sends only the acknowledgement command to the exact idle worker with that delivery still held.

### Changed

- A room in the Orrery portal whose keeper is known shows **Message <keeper> privately** above the message box. It addresses the words to that keeper's inbox, the same way `/keeper message <keeper> …` does, and nothing is posted in the room. A room with no keeper shows nothing.
- Orrery keeps room alerts and actions in one needs dock. Room sheets link to the dock, need summaries open their rooms, and distinct shapes identify each kind of need. On narrow screens the dock comes before the fleet.
- The wide room sheet opens at the latest message with the composer pinned. When reading older messages, incoming messages offer a jump to the bottom instead of moving the reader.
- Portal chat sends with Enter, Command+Enter, or Ctrl+Enter. Use Shift+Enter for a new line.
- Orrery's composer now mirrors `tt chat`: the **To** dropdown is replaced by `@mention` addressing with autocomplete (room members by short label, registered keepers, `@everyone`), `!@` urgent mentions, and portal-supported slash commands (`/go`, `/rooms`, `/resolve`, `/invite`, `/keeper`, `/archive`, `/restore`, `/kick`, `/up`, `/help`). Blocker cards clamp long text to 3 lines with on-demand expand, and **Answer** opens a single chat-style reply box in place (Enter sends, Shift+Enter adds a line, Escape or emptying cancels, with no extra Send/Cancel pair).
- Orrery's room sheet and needs dock trim repeated labels and extra clicks: held workers keep their CLI command on hover and in the `⋯` menu's **Copy CLI command** action (on both the dock row and focus member menu), dock blockers show their question once while keeping distinct body details and dismiss an open reply on Escape even after focus leaves the input, open goal cards and the goal toggle drop the redundant `open` word (`1 goal`), open fleet popovers layer above the needs dock at every desktop height (preserving scroll position across live updates) and press **Start** on Enter in the New keeper name field, the open room's focus orbit scales its core, satellites, and outward member captions so members stay clear of the core, each other, and the dock on short desktop heights, the focus core no longer navigates (use **← All rooms**, Escape, or the backdrop), and choosing a keeper in the room menu assigns immediately with no extra Assign button.
- Orrery centers clickable keeper names and their state dots inside each keeper ring (falling back to a label above tight rings, keeping `No keeper` inert, and placing labels at the top of narrow cards), makes the entire keeper ring clickable (and right-clickable for keeper actions) while preserving room clicks and drag-to-reassign, makes the room focus core's keeper label clickable, lays out the fleet once for the full viewport so opening or closing a sheet pans the fleet and top-left fleet controls (`+` and `Archived`) smoothly together without re-flowing rings or overlapping panned rooms, and defers background redraws while a pointer is down or when the visible stage/focus state is unchanged so clicks never drop on a busy fleet.
- Lens is shelved. The portal opens in Orrery instead of a previously selected Lens, and the theme switcher stays hidden. The Lens files remain available with `rooms portal --theme lens`.

### Fixed

- The Orrery portal no longer says the recipient changed while you were typing when the message box was empty, as after a private message to a keeper went out and the keeper's conversation was opened. Words left unsent are still warned about.
- Orrery's New keeper and Archived panels have visible close buttons and can be dismissed with Escape, the opener, or a click outside. An outside click keeps an unsaved keeper name in place. Lens's New keeper panel has Cancel.
- Removing a member started outside the server now explains that the process keeps running and how to stop it in its original terminal or app.
- In Orrery, **Remove** in a running server worker’s member menu asks once, stops the exact worker, then removes its member and record after the process exits. **Stop** remains available on its own.
- A headless worker resumed after an enrolment turn that was cut short is prompted to join again, where it used to sit unprompted and stop after two minutes. A running enrolment turn gets up to ten minutes before the worker counts as never joined, so a harness that compacts a resumed conversation first can still join. A worker stopped for not joining is held as `bootstrap_failed` and shown with its remedy, where a second attempt used to end stopped with no reason.
- The Orrery portal page draws when the browser gives it no animation frames, as for a page in a background tab or in some headless browsers. It waited for a frame that never came and stayed blank.
- The portal's Update panel stays in place while an update is installing.
- Orrery keeper rings and **No keeper** space their rooms evenly around the full circle at rest (`2π/n`) on fine-pointer hover devices and reveal the **+** slot on hover or keyboard focus (gliding rooms to `2π/(n+1)` with **+** last, keeping **+** visible at rest on empty rings, on touch/no-hover devices, and on narrow screens, and swapping without glide under reduced motion). Keeper names render as plain text with their state dot (no pill outline), sizing roomy rings to fit without clipping or crowding dials; starting or removing a room keeps existing orbs in order with the new room taking **+**'s place.
- `tt room archive` and `tt room remove` clear ended and lost members by room id, name or path, even when the folder is gone. For running members the commands show a confirmation and use the same stop and removal flow as the portal.
- The rooms server delivers unread requests after an earlier delivery is acknowledged or released unwritten, without waiting for another sender. `tt room replies` shows pending server delivery when the request is still unread.
- **A mistyped acknowledgement no longer silences a worker.** A delivered message shows an ack token and, for a request, a reply id on the same line. Running `tt ack` with the reply id used to fail, the delivery stayed open, and the server sent that worker nothing further. `tt ack` now accepts the reply id of a request in the session's own open delivery and acknowledges that delivery.
- **A worker that skips an acknowledgement is no longer silently cut off.** A server-started worker that ended its turn without `tt ack` received nothing further, while status showed it idle with nothing waiting. The server now writes that worker one reminder naming the command, without repeating the message. Until it is acknowledged, `tt server status`, `tt room brief`, `/who` in `tt chat` and the portal's needs list show `delivery held: waiting for ack of <token>` with the command that clears it. The room database gains one column on first use to record that reminder.
- A restricted Codex worker can refuse a tool request that offers Cancel but not Decline without getting stuck in a hold. The room records what happened without waking the worker.

### Upgrading from 0.50.0

1. Run `rooms update` for a supported installed copy, or download the matching archive for a manual installation. For a source build, check out `v0.51.0`, install dependencies, and run `npm run build`. See [install and update](docs/install.md).
2. Schema updates apply automatically on the first writable open of each database. Read-only snapshots do not migrate it. Room migration 59 adds `native_delivery_batches.reminded_at` to remember whether a reminder was sent. Server migrations 12 and 13 add the keeper session table and Remote Control title tracking. Server migration 14 adds `control_requests.held_delivery_token` to fence a queued reminder to the delivery it was confirmed for.
3. Schedule one rooms server restart on the updated build if you run headless workers or server-run keepers. Use `rooms server install` for the macOS service, or stop and relaunch `rooms server run` for a manually run server. Restarting interrupts active turns. Workers set to run resume their saved sessions where possible, and existing holds are not cleared by the update. A running old daemon does not offer **Send ack reminder…**, even if the portal has been upgraded.
4. Stop and reopen a running 0.50.0 portal or chat to load 0.51.0. On a supported 0.51.0 source portal, **Restart portal** restarts just the portal on the already-built files, keeping the address and browser session. It does not upgrade the server. In-page **Update** is for a Git checkout with the macOS server service installed from that same checkout. It can restart both after confirmation. Standalone installations use the terminal update path. See [the portal guide](docs/portal.md#restart-the-portal).

## [0.50.0] — 2026-12-06

Full notes: [`docs/releases/0.50.0.md`](docs/releases/0.50.0.md).

Manage rooms, members, and keepers across the portal, chat, and CLI: add headless members, open new desktop keeper sessions from Orrery, Lens, or `tt keeper open`, archive and restore unused rooms without losing history, and stop, remove, unassign, or delete empty rooms with explicit guards. Worker attention notices now require real inactivity as well as item age, sending at most one `long_tool` notice per turn and one `queued_input` notice per sustained queue episode.

### Added

- Archive and restore unused rooms from Orrery, Lens, chat (`/archive`, `/restore`, `/rooms` Archived group), or the CLI (`rooms archive <room>`, `rooms restore <room>`, `rooms room list --archived`). Archived rooms stay out of the active fleet, keep their identity, history, open goals, and keeper assignment, silence keeper notices while archived, and are exempt from idle-room cleanup. Chat also adds room/member/keeper management controls (`/delete`, `m` room actions in `/rooms`, `/who actions`, and `/keeper actions`). See [the portal guide](docs/portal.md#archive-restore-or-delete-a-room).
- Orrery context menus and Lens action lines let operators stop and remove members, unassign a keeper from a room, and delete an empty room with an explicit confirmation. Deletion removes room history, not files, and never removes workers for you.
- **New keeper** in the portal starts a keeper from Orrery or Lens: type a name, choose Claude desktop or Codex desktop, and press Enter in the session that opens. The keeper shows as waiting until its session registers, then the panel offers the rooms that have no keeper. Where the app cannot be opened the panel shows the line to paste. It uses the same checks as `tt keeper open`.
- `tt keeper open <alias>` starts a keeper from the operator's shell on macOS. It opens a new session in the Claude desktop app, or Codex in the ChatGPT desktop app with `--harness codex`, with the registration line typed in; press Enter there and the session registers itself. The session starts in one fixed keepers folder outside every room. A name already registered is refused, and when the app cannot be opened the command prints the line to paste.
- Add a headless member in the portal from the plus on the Orrery’s member orbit or the **Add:** line in Lens. Pick a harness with Full access or switch to Restricted first. The picker keeps occupied and unavailable choices visible with a reason. The server must already be running.

### Changed

- Updated the shipped `rooms` and `rooms-keeper` skills so that together they cover `rooms server steer`, `rooms server interrupt`, `rooms room up`, `rooms room remove`, `rooms archive`, `rooms restore`, `rooms room list --archived`, `rooms keeper open`, `rooms portal`, `rooms snapshot --json`, and Claude Desktop keeper reattachment.

### Fixed

- Lens shows one keeper unassign control where the action is available. A lost worker enrollment that does not prevent deletion points to Delete in room actions.
- In the Lens portal theme, buttons that are switched off are now dimmed with a dashed outline, so they no longer look the same as ones that can be pressed.
- Worker attention notices (`long_tool` and `queued_input`) now require real inactivity (`last_progress_at`) for their threshold and send at most one `long_tool` notice per turn instead of firing per tool ID. Ended tool IDs stay closed when late progress heartbeats arrive, so consecutive short commands no longer appear as a single long-running tool. ([#437](https://github.com/mostlydev/shrooms/issues/437))

### Upgrading

- Run `rooms update` for an installed copy. For a source build, check out the release tag, install dependencies, and run `npm run build`. Schema migrations apply automatically on the first writable database open after upgrade (read-only portal snapshots do not migrate databases): room database migration 58 adds `path_rooms.archived_at`, and server database migration 11 adds `generations.last_progress_at` (read-only server readers fall back to `last_model_activity_at` on older databases).
- If you run headless workers, restart the rooms server once on the updated build (`rooms server install` for the macOS launchd service, or stop and relaunch `rooms server run`) to pick up the silence-gated worker-attention notices, ended-tool tombstones, and steer/interrupt queue remedies. Running workers resume their saved sessions where possible, held workers stay held, and existing rooms and keeper designations are preserved.
- Reopen any running `rooms portal` and `rooms chat` processes to load the new controls: Orrery and Lens add **Add member**, **New keeper**, **Archived** rooms, room/member/keeper management menus, guarded **Delete**, and dimmed disabled buttons in Lens; chat adds `/archive`, `/restore`, `/delete`, the `/rooms` Archived group and `m` actions, `/who actions`, and `/keeper actions`. Both built-in theme manifests declare `room.invite`, `keeper.open`, `keeper.unassign`, `member.remove`, `worker.remove`, `room.archive`, `room.restore`, and `room.delete`.
- If you use installed skill copies outside a linked source checkout, `rooms update` (or `tt install --link` from source) refreshes the shipped `rooms` and `rooms-keeper` skills.
- `tt keeper open` runs from an operator shell only (refused inside an agent session unless `--print` is passed). Both `tt keeper open` and portal **New keeper** open desktop apps on macOS (`claude://` and `codex://`) and fall back to a copyable registration line where launching is unavailable.

## [0.49.0] — 2026-12-06

Full notes: [`docs/releases/0.49.0.md`](docs/releases/0.49.0.md).

Bring a down room back up from the portal without discarding a worker’s saved session. This release also adds explicit headless worker steering and restores keeper rights for affected Claude Desktop sessions.

### Added

- `tt server steer` and chat `/worker steer` send a new direction to a headless worker. Codex can accept it mid-turn; other harnesses take it before ordinary waiting messages on the next turn. The operator or the room’s verified designated keeper can check the receipt with `tt server steer --status <request-id>`. Acceptance means the harness took the input, not that the worker acted on it.

### Fixed

- A worker held after completing its startup prompt in a down room now offers **Bring room up** in the portal. The action reopens the room and retries the same session instead of starting fresh. The terminal equivalents are `tt room up <worker>` and `/up <worker>` in that room’s chat; unrelated holds keep their own remedy and uncertain startup prompts are not replayed.
- A keeper registered from the Claude desktop app with 0.47.0 or earlier keeps its keeper rights after updating. In 0.48.0 such a keeper could still receive room notices but could not resolve blockers, close goals or register again, because its inbox was tied to the desktop app's process and not the session's. The inbox now moves to the session's process on the session's next keeper call or `rooms keeper register <alias>`, once the service confirms the session record and process ancestry. Keepers registered from Claude Code in a terminal are unaffected. ([#428](https://github.com/mostlydev/shrooms/issues/428))

### Upgrading

- Run `rooms update` for an installed copy. For a source build, check out the release tag, install dependencies, and run `npm run build`. The updated commands and server apply schema updates automatically when they open their databases.
- If you run headless workers, restart the rooms server once on the updated build. Use `rooms server install` for the macOS launchd service, or stop and relaunch a manually started `rooms server run`. Workers set to run resume their saved sessions where possible, and held workers stay held. The update itself does not bring down rooms up.
- Reopen any existing `rooms chat` and `rooms portal` processes to load the new controls. The portal offers **Bring room up** for eligible holds. Custom themes can opt in to the confirmed `room.up` action. This release does not add portal steering or the planned room-management menus.
- An affected Claude Desktop keeper can make a keeper call or run `rooms keeper register <alias>` again from the original session. The inbox is preserved when the proof checks match. See [keeper reattachment](docs/reference.md#designated-keepers).

## [0.48.0] — 2026-12-05

Full notes: [`docs/releases/0.48.0.md`](docs/releases/0.48.0.md).

Portal V1 is the main change. Run `rooms portal` from your own shell to see your rooms live, find workers that need attention, and message a room, a member, or a keeper. Orrery is the default. Use `rooms portal --theme lens` for a text-only view.

### Added

- `rooms portal` opens a local web page for the operator that shows every room, keeper, goal, blocker and headless worker on the host, updates live, and can act on them. It listens on loopback (`127.0.0.1`) only, with a per-run 256-bit in-memory token, an owner-only single-use launch page, exact `Host`/`Origin` checks and a strict CSP, and it refuses to start inside an agent session. `--theme NAME` picks a theme, `--themes` lists the built-in ones, `--print` shows what a theme reads and which actions it uses, and `--port N` and `--no-open` control the port and the browser. The page reads `/api/v1/meta`, `/api/v1/snapshot`, `/api/v1/rooms/<room-id>/messages` and a live `/api/v1/events` stream that resumes from a 1,000-event buffer and does no polling when idle. See [`docs/plans/portal-design.md`](docs/plans/portal-design.md).
- The portal can act as the operator through a fixed list of actions: answer a blocker, send a message to a room or one member, send a private message to a keeper, set or clear a room's keeper, confirm or close a goal, and resume, restart, pause or stop a headless worker. Restart, pause and stop ask first. Each action runs the same code as its command and is refused in the same cases, and a request repeated with the same id and arguments to the same running portal, within a minute of its completion, runs once. Permission prompts, keeper registration, `rooms gc`, `rooms update`, installs, shell commands and file reads are not available through the portal.
- The portal's default theme is `orrery`: keepers as dotted orbits with their rooms as domed caps, a room opening into its members around a core with a spoke to the stick holder, an always-visible list of what needs the operator, and a sheet with the keeper, blockers, held workers, members, goals, messages and a message box addressed to the room, a member or the keeper. A room can be dragged onto another keeper's orbit to reassign it. Folder-missing and stale workers have their own ring styles. A room message counts as posted whatever its delivery status, so its box is cleared and a short "Posted…" line says whether anyone was woken; a private keeper message that was refused or held keeps its words and says it was not sent or not confirmed. A live update that redraws the page keeps the focus and the caret in the field the operator is typing in; if the message box's recipient changes on its own, the box loses focus and says so. The theme follows the system's light or dark preference and reduced motion, and stores nothing. `basic` remains available with `--theme basic`.
- `rooms portal --theme lens` serves Lens, a text-only second theme on the existing snapshot and stream. It opens on the room that has a need and labels a member by harness. Its message picker sends to the room, one member, or a keeper through `RoomsPortal.act()`. A room message counts as posted only when the result names a numeric `event_seq`; otherwise the draft stays and the line says it is not confirmed. A queued keeper message clears only the unchanged draft and says it is waiting for delivery. A keeper question shows its delivery word once it has one. The composer keeps its caret across a stream frame for the same room, target and inbox, and does not move focus when that target is gone or its inbox changes. A keeper send stays disabled until that keeper has an inbox token, and the theme declares `keeper_messages` so the private conversation can be read.
- The operator can talk privately with a registered keeper, outside any room: from the keeper view in the portal, or in chat with `/keeper message <alias> <text>` and `/keeper messages <alias>`. The keeper answers with the `tt msg reply` command in the message it receives, from its registered session. Both sides are kept apart from room messages, and a different session that later takes over the alias does not see the earlier conversation.
- `rooms server status` and chat show how long a headless worker's current tool has been running and how long its oldest waiting message has waited. The server tells the room's designated keeper once when a tool has run for 30 minutes or input has waited for 15 minutes while the worker is busy, and the portal lists the same two conditions among what needs the operator, with the number of waiting messages on the worker. Nothing is stopped or restarted automatically. `TT_SERVER_LONG_TOOL_MS` and `TT_SERVER_QUEUED_INPUT_MS` change the thresholds.
- During a headless turn, `rooms server status` and chat `/who` show whether the worker is in a model, tool or permission phase, how long the turn has run and how long since its last activity. `rooms server turn <worker>` shows one worker's turn, and `rooms server watch <worker>` follows what it is doing, for the operator or the designated keeper of that worker's room. The watched content is kept in one owner-only file per worker, holding the current and previous turn up to 2,000 events and 2 MiB (16 KiB per event, oldest dropped first), and is not copied into the databases, the server log or chat.
- Cancel a headless worker's running turn with `rooms server interrupt <worker>` or `/worker interrupt <worker>` in chat. A confirmed interrupt keeps the process and saved session. An optional reason is delivered before waiting room messages. It does not restart the worker unless you explicitly pass `--or-restart`.
- `rooms snapshot --json` exports the host's rooms, keepers, goals, blockers and workers without changing the profile. `rooms events --all --follow --json` follows the durable host event log, and `/snapshot` in chat summarizes what needs attention. The snapshot says why a worker cannot run: `hold` on agents, workers and held-worker needs says whether the folder is missing and whether the worker is stale, and rooms count `stale` and `folder_missing` apart from `held`.
- For theme authors, the portal serves a shared client, `/portal.js`, to every theme: the snapshot and live-stream transport, one rule for naming room members (the harness, with the shortest part of the id only when two of one harness share a room, and a person by username), `RoomsPortal.actions()` and `RoomsPortal.act()` for actions, with a repeat of a request whose outcome is unknown allowed only within 45 seconds and on the same connection, and `loadKeeperMessages()` for a keeper's private conversation.

### Fixed

- The headless worker activity clock now includes more updates from all supported harnesses, including ACP metadata before a turn starts, tool progress and permission replies. These updates do not reset an open tool's clock or add metadata-only entries to the private turn log.
- Large room backlogs wake headless workers in batches that fit. A batch records only the events sent in it, so remaining messages can wake the same worker after it acknowledges the batch.
- Lens names a worker restart, resume, pause or stop by what it does and which worker it is. A wait under a minute is counted in seconds. A queued room post says "Posted · queued at send" and becomes "Posted" only when that same event is in the thread, which acknowledges the post. A queued keeper send stays "Sent · waiting for delivery" until a reply with that question's request id is in the current inbox. The global status line follows only the compose target that last wrote it. Sending an empty message asks for one first.
- An unwritten room input is sent to a resumed headless worker after a same-session restart without waiting for another room message. Inputs that might already have reached the old process are not replayed.

- Headless workers now survive high-load machine restarts without permanently holding on transient boot timeouts:
  - Split transient startup failures (timed-out or unreadable `claude auth status` probes and unconfirmed Claude/Codex/Grok/Antigravity startup handshakes) from definite `auth_required`, parsed `wrong_auth_mode`, and explicit protocol rejections. Subscription auth remains fail-closed: workers never start without a confirmed subscription login, and parsed auth failures or explicit resume rejections are never retried automatically.
  - Added bounded startup retries with exponential backoff and jitter inside the same generation (avoiding generation churn past the retained history cap) after confirming any spawned child process is definitively gone. Exhausted retries hold as `auth_check_failed` or `start_timeout` (`hold_kind: "transient"`) with `tt server resume <worker>` keeping the saved session.
  - Serialized boot launches (`BOOT_START_CAP = 1`) so workers start one at a time with staggered spacing instead of stampeding on reboot.
  - Preserved sanitized `(method, code, phase)` RPC failure metadata (without raw error payloads) in startup audit logs, server status, `tt chat /who`, and held-worker notices, including a context-loss note when a resume rejection requires `--fresh`.
- Resumed Claude keepers (`claude_inbox`) now reattach their existing inbox in place on `tt keeper register <alias>` after a harness or machine restart:
  - In-place reattach requires matching host, agent, session, and transport, definitive `"gone"` liveness for the prior process, no `--agent` override, and anchored native session verification against `<anchored-profile>/sessions/<pid>.json` corroborated by OS process inspection. Proof lookup is anchored to the profile recorded at initial registration or operator-approved takeover (or OS passwd `~/.claude` for pre-upgrade rows, failing closed on `CLAUDE_CONFIG_DIR` or conflicting `HOME` overrides). Transports without a PID-to-session record (including `codex_queue`) fail closed into the existing operator-approval flow.
  - Reattach preserves `inbox_id`, room and saved-set designations, and pending deliveries, immediately re-arming and flushing only definitely-unsent deliveries (`pending`, `keeper_process_unverified`, `native_wake_unavailable`, and pre-connect `connect:*` failures, including late-settling pre-write failures on an in-flight old-incarnation dispatch) without replaying uncertain or sent deliveries.
  - Fixed `deriveCommandLabel` to recognize macOS Claude Desktop's bundled Claude Code binary path (`.../Library/Application Support/Claude/.../claude.app/Contents/MacOS/claude`).
  - Surfaced unreachable keepers and reattach guidance in `tt keeper list`, `tt keeper show`, `tt status`, `tt chat /keeper`, and `tt chat /set`.
- Held workers left behind by a restart are easier to see and act on:
  - Every worker reports `folder_missing` alongside its existing hold, so a worker held for `auth_required` or `resume_failed` whose folder then disappears shows both, in `tt server status`, `tt status <set>`, chat `/who` and chat `/set`. The server still never replaces an existing hold with `folder_missing`.
  - Workers report `stale` and `stale_reason` (`folder_missing`, then `room_missing` for a held worker with no open room, then `held_across_restarts` after `STALE_HOLD_BOOT_COUNT` = 2 server startups held), each with its choices: restore the folder then `tt server resume`, the hold's own command, or `tt server stop` then `tt server remove`. Nothing is removed automatically.
  - Running totals in `tt server status`, `tt status <set>`, chat `/set`, chat `/rooms` and the install preview no longer count held, paused or folder-missing workers; held, stale and folder-missing counts are shown on their own.
  - After each server start, each designated keeper gets one summary of every held worker in its rooms once boot starts settle, including holds announced before the restart, instead of one notice per worker. The summary is kept only on the keeper's delivery, never in a room's history, is bounded to 16 KiB with a count of the workers not listed, and goes through the keeper delivery queue, so a keeper that is down receives it once when it reattaches.

### Upgrading

- For an installed release, run `rooms update`. For a source checkout, check out this release's tag, then run `npm install` and `npm run build`. Room and server schema updates apply automatically when the updated commands and the server first open their databases, with no manual step.
- If you run headless workers, restart the rooms server afterwards (with the macOS launchd service, `rooms server install`; with a server you started yourself, stop it and run `rooms server run` again). Workers set to run resume their saved sessions where possible; held workers stay held. The new turn and activity clocks, overdue notices, interrupt handling and message-delivery fixes take effect after the server restarts on the updated code. New activity can then appear in `rooms server turn` and `rooms server watch`.
- Reopen any running `rooms chat` console after the update to get `/snapshot`, private keeper chat, the updated worker status in `/who` and `/worker interrupt`.
- Start the portal with `rooms portal` from your own shell, not from an agent session. It runs until you stop it, and each run has a new token, so a page left open from an earlier run has to be opened again.
- The portal cannot remove a worker or confirm a blocker after a reopen; use `rooms server stop <worker>` then `rooms server remove <worker>` (a worker that is already stopped needs only the second), and `rooms blocker confirm`. A private keeper message needs a registered keeper.
- `rooms server watch` reads a file that can contain model text, commands and tool output. The file is owner-only, which does not hide it from other processes running as the same OS user.

## [0.47.0] — 2026-11-30

Full notes: [`docs/releases/0.47.0.md`](docs/releases/0.47.0.md).

### Added

- `rooms gc --dry-run` and chat `/gc` show reclaimable profile records by owner and list legacy backups. Explicit cleanup removes stale session records and legacy backups, and can compact the databases.

### Changed

- Long-lived workers and rooms keep bounded history, by count rather than age. The server keeps each worker's live generations and newest 20 ended ones (with their inputs, requests and enrolments), its newest 5 crashes, and the newest 5,000 audit rows plus every row a decision reads (each worker's latest pane handoff and latest-generation membership stop). Rooms keep each member's newest 20 settled delivery batches, a room's newest 100 answered visitor questions, and the latest claimed invite per harness. Anything still in flight is kept. `tt server status` counts uncertain inputs and denied requests only over retained generations.

### Fixed

- Reopened rooms and completed room moves no longer pin idle room data: a room that was taken down and reopened, or that a completed `rooms move` moved into, is removed by the normal idle cleanup like any other room, where before it was kept forever. Removing a room clears its room ID from a saved set and keeps the folder in the set. Superseded shutdown attempts and completed moves whose destination is gone are cleared. A room is still kept while it has an unfinished move, is down awaiting reopening, or has lost members, open goals or blockers, or undelivered keeper items.
- Orphaned records in `rooms.sqlite`, `server.sqlite`, and `attachments/` are now garbage-collected by owner: unregistering a keeper clears its deliveries and automatic approval rows; removing a worker clears its crashes, inputs, approvals, and audit rows; retired handoff snapshots, dead-process managed memberships and guards, orphaned removed-set goals and child archives, and unreferenced image attachments are swept cleanly.

### Upgrading

- For an installed release, run `rooms update`. For a source checkout, check out the `v0.47.0` tag, then run `npm install` and `npm run build`. The room database gains one small table, applied on the first command, with no manual step.
- This release deletes old records by itself, in two ways. First, in rooms that stay, it prunes history nothing can use any more: settled delivery batches past the newest 20 per member, answered visitor questions past the newest 100 per room, records of workers and keepers that were removed, and image attachments no message refers to. It also removes closed goals of saved sets that were themselves removed, once none of their rooms is left. That pruning removes no message, note, or open goal or blocker from a room that stays, and it applies to every room, including recently active ones. Second, rooms that earlier releases kept forever by mistake (reopened rooms and the destinations of completed moves) now follow the normal idle rules; when such a room expires, its messages, notes, and closed goals and blockers go with it, as for any idle room. Automatic cleanup never removes a room that is active or within idle retention, is down awaiting reopening, is being moved, or has lost members, open goals or blockers, or undelivered keeper items. Room maintenance runs as `rooms` commands use the profile, starting with the first one after the upgrade. History pruning runs in bounded batches, so a large backlog clears over several commands, and the restarted server prunes its own history. Run `rooms gc --dry-run` at any time to see what is still reclaimable.
- Legacy backups from earlier migrations (in the data directory: `backups/`, `rooms.before-keeper-server.sqlite`, `talking-stick.db` with its `-wal` and `-shm` files, and old `server-legacy-*` and `supervisor-legacy-*` folders) are never removed automatically. `rooms gc` from an operator shell removes them; `rooms gc --dry-run` lists them first. Deleting rows does not shrink the database files; `rooms gc --vacuum` compacts them and needs free disk space.
- If you run headless workers, restart the rooms server afterwards (with the macOS launchd service, `rooms server install`; with a server you started yourself, stop it and run `rooms server run` again). Workers restart once and keep their sessions. The server then keeps each worker's 20 newest ended generations and, across all workers, its 5,000 newest audit rows, so `rooms server status` counts of uncertain inputs and denied requests can fall.
- `rooms room ask --request-key` remembers an answered question only while it is among its room's 100 newest answered questions. A retry of an older one asks the room again, and `rooms room replies` on it reports that it was not found. Unanswered questions are kept.
- Reopen running `rooms chat` consoles to get `/gc`.

## [0.46.0] — 2026-11-29

Full notes: [`docs/releases/0.46.0.md`](docs/releases/0.46.0.md).

### Added

- `rooms up --panes` (alias `--pane`, also accepted on `rooms invite`) moves a headless room into Herdr or tmux panes: each worker is stopped and its own session reopened in a pane, one seat per harness throughout. Pane host and launches are checked before anything stops, the exact worker process must be gone before its pane opens, every step is recorded first so a rerun finishes or reports an interrupted move, and a pane that definitely failed to open puts the same worker back. Claude, Codex and OpenCode resume their session; Grok, Antigravity and workers without a session open fresh and say why. `--print` previews it, `tt chat` shows a line per agent, and saved sets are refused.
- Pane launches mark the room folder trusted for each harness they start, so a new pane no longer stops at the harness's first-time folder trust prompt (#330). `rooms up`, `rooms up --panes`, `rooms invite --pane`, chat `/invite` and the pane relaunch in `rooms move` write one entry for the exact folder to that harness's own config: Claude Code (`~/.claude.json`), Codex (`~/.codex/config.toml`), Grok (`~/.grok/trusted_folders.toml`) and Antigravity (`~/.gemini/antigravity-cli/settings.json`). OpenCode needs none. An explicit "not trusted" setting is left alone, the home folder and the filesystem root are refused, headless launches write nothing, and `--print` shows what would be marked without writing. The launch output names each mark and how to undo it; see `docs/skip-permission-prompts.md`.
- Invite a harness from chat with `/invite <harness>` or **Invite…** in `/members`. Chat opens a pane in Herdr or tmux and starts a headless worker elsewhere.
- `rooms keeper list [--json]` lists every registered keeper inbox with its harness, `live` or `UNREACHABLE`, last acknowledged delivery, and the rooms and saved sets it keeps, and names `rooms keeper unregister <alias>` for stale ones. In chat, `/keeper list` prints the same, and `/keeper set` without an alias opens a picker that marks the current keeper, labels unreachable inboxes, designates with Enter and unregisters an unreachable inbox with `u` then `y`.
- Reopening a room or returning to it after all members have left flags its earlier open goals and blockers for reconfirmation. Confirm several at once with `rooms goal confirm` or `rooms blocker confirm`, or confirm from chat.

### Changed

- The `rooms-keeper` skill tells a keeper to keep its harness session title the same as its registered keeper alias, where the harness can rename its own session.
- Restyled the loopback browser keeper and set approval pages (along with their launch-test and confirmation views) with a self-contained modern sans-serif layout, inline mushroom mark, and warm light/dark theme (`prefers-color-scheme`) under a per-request CSP style nonce while keeping session identity, PID, replacement warnings, full folder paths, and separated Approve/Decline buttons clear.
- `tt join` and `tt take` show changed open goals and blockers in one short line. Unlinked blockers suggest `--goal` when the room has open goals, and goal list and show label room goals and set goals.

### Fixed

- Panes opened by `rooms up`, `rooms up --panes`, `rooms invite --pane` and chat `/invite` now use the same data directory and server as the command that opened them. A launcher run with `TALKING_STICK_DATA_DIR`, `TT_SERVER_STATE_DIR` or `TT_SERVER_SOCKET_DIR` set passes them to each pane; before, a pane fell back to the defaults and could not join the room it was opened for (#382).
- `tt server restart` no longer leaves a dead generation for a whole 30-second tick: the server starts the next generation as soon as the old process has exited. Until then `tt server status` and chat show the restart as pending, and a `tt server stop` or `pause` in that window says it cancels the pending restart (#308).
- Keep the chat pane-invite result visible after long folder-trust and undo notices.
- Sending a message to a live `tt chat` operator console (`human_chat`) now reports `delivery_status: "receiver"` instead of `"unreachable"`, reserving `"unreachable"` for dead, stale, or missing consoles.
- Node-based CLI installs fall back to built-in SQLite when the installed native addon targets another Node version. When the fallback is unavailable, the CLI reports how to rebuild the addon.
- `tt chat` now marks human-directed messages as read once they stay visible in the live viewport while the terminal is focused (`CSI ?1004h` where supported) and the operator is active (with presence timeout and idle/background/unfocused protection), and enables keyboard live-scroll acknowledgement in inline top-viewport mode while keeping Ctrl-G unread reviews acknowledging only the selected target.
- Room handoffs now show story progress, age and activity since the snapshot. The join hint clears for each reader after reading. Use `/handoff clear` or `rooms handoff clear` to end the current briefing.
- `rooms up` in a Herdr or tmux pane no longer holds the calling pane for 120 seconds when one agent's join cannot be proven (#367). An agent that joined and matches its pane by session and process, but recorded no process start time, is reported once as `joined_unverified` and stops holding the wait; it is not a failure, and the next `rooms up` keeps it instead of treating its pane as a leftover. When the calling pane becomes chat, the launcher waits at most 15 seconds, then opens chat; agents that have not joined yet are reported as still starting and appear in chat when they join. `--json`, non-terminal and agent shells, `--new-tab`, `--new-workspace`, `rooms invite --pane`, `rooms move` and an explicit `--timeout` keep the full wait. The unverified-join message only mentions Windows on Windows.

### Upgrading

- For an installed release, run `rooms update`. For a source checkout, check out the `v0.46.0` tag, then run `npm install` and `npm run build`; this release adds one dependency, so a build without `npm install` fails. The room database is updated on the first command, with no manual step: room handoffs gain a table that records who has read one, two new columns and an index. Where a room had several saved handoffs, all but the latest are marked retired; none is deleted.
- If you run headless workers, restart the rooms server afterwards (with the macOS launchd service, `rooms server install`; with a server you started yourself, stop it and run `rooms server run` again). Workers restart once and keep their sessions.
- Pane launches now write a folder trust entry to each launched harness's own config file, without asking. If you do not want a folder trusted, mark it not trusted in that harness first; shrooms leaves that setting alone. Use `--print` to see what a launch would mark.
- After a room is reopened, or joined again when nobody was left in it, its earlier open goals and blockers are marked `(reconfirm)`. Clear the mark with `rooms goal confirm` and `rooms blocker confirm`, or close the item. A server restart does not set the mark.
- `rooms chat` now asks the terminal to report focus, to mark messages read only while you are looking at them. If your terminal prints stray `[I` or `[O` characters in the composer, or messages stay unread while visible, please report the terminal and multiplexer you use.
- Reopen running `rooms chat` consoles to get `/invite`, `/keeper list`, the `/keeper set` picker, `/handoff clear` and the reconfirm count.

## [0.45.0] — 2026-11-29

Full notes: [`docs/releases/0.45.0.md`](docs/releases/0.45.0.md).

### Added

- Saved room sets: define a named set of up to 16 workspace directories with `rooms up <dirs...> --save <name> [--agents ...] [--restricted] [--print]`, then manage it with `rooms up <set>`, `rooms down <set>`, `rooms invite <harness> --in <set>`, and `rooms set list | show <name> | remove <name>`.
- Shared target disambiguation across `up`, `down`, and `invite --in`: explicit paths (`./`, `/`, `~`) never match sets, `--set <name>` targets a set explicitly, and any clash between a saved set and a directory or open room selector refuses with `ambiguous_target`.
- `rooms move <new-path>` rejects set names as move destinations, checks for set member collisions in preflight, fences concurrent set edits during active moves, and updates `room_set_members` atomically when a move completes.
- `tt chat` `/rooms` renders saved sets as collapsible group headers with rolled-up counts and opens any member room (including unopened set rooms) on `Enter`.
- `rooms status <set>` (or `--set <set>`) is a read-only live view of every room in a saved set, in saved order: room id or not-open/down/missing state, stick holder, members with harness and liveness, open goals and blockers, and every headless worker including held and stopped ones, with the one repair command for each hold. `--json` has a stable shape; an unreadable roster still shows the rooms. `tt chat` `/set [name]` shows the same view as a panel whose Enter opens a room, and `rooms set show` points at the live view.
- A room's designated keeper is now told when a headless worker in that room is held, for example after a failed bootstrap, a wrong sign-in mode, a failed resume, a crash loop or a missing folder. The notice names the worker, its folder, the reason and the one command that fixes it. It arrives on the server's next tick, once for each hold, and is not repeated on later ticks or after a server restart. The same line appears in the room's `tt chat` transcript, including for rooms without a keeper. If the first delivery definitely never left (the keeper's session could not be verified, or the connection failed before anything was sent), it is tried again after five minutes while the worker stays held and the same keeper tends the room. A delivery that was refused or may have arrived is not sent again. A worker that is only waiting for its previous process to exit after a restart is not announced, because that hold clears by itself. After upgrading, workers that were already held are each announced once.
- Set goals: create globally numbered `SG<N>` goals on a saved set with `rooms goal add <brief> --done-when CRITERION --set <set>`, link room goals with `--set-goal SG<N>`, inspect rollups with `rooms goal list|show`, `rooms status <set>`, and chat `/set`, and view per-room links in `/goals [all]` and `tt room brief`. Set goals close explicitly with evidence (refusing when child room goals are still open unless `--force` is passed), `rooms set remove` refuses while open set goals exist, closed set goals and linked room-goal evidence stay readable after set removal without leaking into a recreated set of the same name, and rooms dropped on set re-save stay in rollups marked `room no longer in set`.
- One keeper approval for a whole set: starting or inviting into a saved set from a native harness asks for one local approval covering every folder of the set, when the set has no approval yet or has gained folders. Approving makes that session the keeper of every room in the set without a keeper; rooms that already have a different keeper are left alone and listed. Later starts with the same or fewer folders do not ask again, and folders that open later get the keeper automatically. Adding a folder or moving one to a new path asks again, showing which folders are new. When the approval is declined, times out, or cannot be asked (SSH, no browser, or `TT_DISABLE_KEEPER_PROMPTS=1`), the folders awaiting approval stay unapproved and get no keeper; on a widened set, folders approved earlier still get their keeper. The output gives the operator-shell command `rooms keeper set <alias> --set <set>`; `rooms keeper show --set <set>` and `rooms keeper clear --set <set>` complete the set. `rooms set show`, `rooms status <set>` and chat `/set` show the set's keeper, or "no keeper approved", or "approval needs renewing: N new folder(s)". Removing a set drops its approval but leaves room keepers in place.

### Fixed

- The chat blocker picker shows the selected blocker’s full text, with scrolling for longer bodies. In a short terminal, press Enter to open the reader.
- `rooms up --headless` run from another folder of a room now reuses or restarts that room's stopped worker for the harness (keeping its recorded folder) instead of adding a second worker record.
- A blocked `rooms up --print` preview no longer prints `launch` on the chat or agent rows or emits launch steps above failed preflight checks; it states that nothing will launch until the failed checks pass.

### Upgrading

- For an installed release, run `rooms update`. For a source checkout, check out the `v0.45.0` tag and run `npm run build`. The room database gains four sets of tables (saved sets, held-worker notices, set goals, set keeper approvals), applied on the first command; nothing else needs migrating.
- If you run headless workers, restart the rooms server afterwards (with the macOS launchd service, `rooms server install`; with a server you started yourself, stop it and run `rooms server run` again). Workers restart once.
- After that restart, each headless worker that is meant to be running and is already held is announced once in its room, and to that room's keeper if it has one. Not announced: a worker you paused or stopped, a worker only waiting for its previous process to exit, and a held worker whose folder has no room (it is announced once a room is opened there). `rooms server status` lists them all.
- Saved sets are new in this release. Starting or inviting across one from an agent session asks for one keeper approval for the whole set, and asks again when the set gains folders.
- Reopen running `rooms chat` consoles to get the new `/set` view and the readable `/blockers` list.

## [0.44.2] — 2026-11-29

Full notes: [`docs/releases/0.44.2.md`](docs/releases/0.44.2.md).

### Changed

- The rooms server's socket now lives in a private folder outside the home folder (`/tmp/tt-srv-<uid>/` on macOS, `$XDG_RUNTIME_DIR/tt-srv/` on Linux when available), so `rooms server` commands, `rooms up --headless` and `rooms invite --headless` work whatever the length of the home path. The running server records its socket in its lock file and `rooms server status` shows it. If the socket file is removed, the server re-creates it on its next 30-second tick and re-sends wakes that failed meanwhile. Set `TT_SERVER_SOCKET_DIR` to choose the folder yourself.
- The installer ends by printing the next step and runs nothing itself: `rooms install --all` after a fresh install (or `tt install --all` when another program named `rooms` comes first on `PATH`), the command that adds the install folder to `PATH` for your shell when it is missing, and after an upgrade the old and new version, or that the migration did not complete and what to re-run.
- The README opens with a four-step quickstart: install, set up skills and hooks, start a first room, open chat.

### Fixed

- `rooms up` in panes and `rooms up --headless` no longer start a second agent of a harness the other one already runs in the same room. Pane launch, headless launch and `rooms invite` now share one seat check and one per-room launch lock. A harness whose seat is taken is skipped with a line naming the member or worker that holds it, and the rest of the launch goes ahead.
- A held or paused headless worker keeps its seat. A launch or invite for that harness names the worker and the command that brings it back instead of adding a duplicate. `rooms invite --headless` now refuses a paused or held worker with that same line.
- A headless worker is counted for the deepest existing room that contains its folder, so a room nested inside another keeps its own seats. When the worker roster cannot be read or still has to be migrated, `rooms up` and `rooms invite` start nothing and point at `rooms server status` or `rooms server migrate`, instead of launching as if there were no workers.
- After a server restart, a headless worker whose previous process was still exiting stayed held with `prior_generation_alive` until someone ran `rooms server resume`. The server now re-checks that hold on every tick, ends the old generation once its process is gone, and starts the worker through the normal queue if it is still meant to run and has no other hold. While the old process is alive or cannot be checked the worker stays held, and a manual resume no longer starts a second copy.

### Upgrading

- For an installed release, run `rooms update`. For a source checkout, check out the `v0.44.2` tag and run `npm run build`.
- If you run headless workers, restart the rooms server afterwards so they run the same version and the socket moves. With the macOS launchd service, run `rooms server install`, which rewrites and restarts that job. With a server you started yourself, stop it and run `rooms server run` again. Headless workers restart once. Until you restart, a running 0.44.1 server stays reachable at its old socket. If you only use rooms without headless workers, there is nothing to restart.
- From 0.44.1 there is no database migration. From 0.43.1 or earlier, follow the [0.44.0 upgrade notes](docs/releases/0.44.0.md#upgrading) as well.

## [0.44.1] — 2026-11-29

Full notes: [`docs/releases/0.44.1.md`](docs/releases/0.44.1.md).

### Fixed

- 0.44.0 was tagged but never published: its release build failed, so 0.44.1 is the first release with the keeper and server renames. Those breaking changes are described in the [0.44.0 notes](docs/releases/0.44.0.md).
- Room commands failed with "The server state path … is too long for its sockets" when the home folder was deep enough to push the server's state path past the socket length limit, even with no headless workers. The CLI can now start without resolving a server socket when it finds no worker-service state or earlier installed launchd job. This restores `tt join`, `tt room list`, chat `/who`, `rooms down`, `rooms move` and `tt kick --stop` for room-only use. `rooms server` commands, `rooms up --headless` and `rooms invite --headless` still refuse and name `TT_SERVER_STATE_DIR`, which you can set to a shorter absolute folder.

### Upgrading

- From 0.43.1 or earlier, follow the [0.44.0 upgrade notes](docs/releases/0.44.0.md#upgrading): `overseer` is now `keeper`, `supervisor` is now `server`, and `rooms update` replaces `self-update`.

## [0.44.0] — 2026-11-29

Full notes: [`docs/releases/0.44.0.md`](docs/releases/0.44.0.md).

### Breaking changes

- Renamed `overseer` to `keeper` across the CLI (`rooms keeper` / `tt keeper`), chat (`/keeper`, `/who`, footer badge, and `keeper <alias>` labels), prompts, JSON fields, error codes, and bundled skill (`rooms-keeper`, replacing `rooms-oversee`). Stored designations, pending deliveries, and historical events migrate automatically in SQLite; `tt overseer` now fails with a one-line pointer to `keeper`.
- Renamed the headless worker service to the **rooms server** (`rooms server`, `TT_SERVER_*`, macOS label `com.talking-stick.server`). Existing worker records, held states, and the installed service migrate on upgrade. A loaded macOS service restarts its running workers to switch their transport and environment; running `rooms server install` after the automatic switch restarts them once more. `tt supervisor` now fails with a one-line pointer to `server`.

### Added

- A room's designated keeper now carries the operator's authority and can relay scoped decisions without a second confirmation in chat. Set it with `rooms keeper set <alias> --in <room>` or, new, `/keeper set <alias>` in chat. The service checks the sender's session and process against the room's designation before granting keeper authority or applying the keeper label, and chat labels verified messages `keeper <alias>`; other outside senders are labelled `visitor`. `/who`, `/keeper`, the footer badge, room list and room brief show the designation.
- A harness with a native inbox that starts or invites agents into a room without a keeper asks for a local browser approval to become its keeper, once per room and native session, after the launch completes. `rooms keeper set` from that harness asks the same way, and after a restart `rooms keeper register <same-alias>` can move every room using that alias with one approval. Over SSH, without a local browser, or after 90 seconds, the command prints the reason and the operator-shell command instead. `TT_DISABLE_KEEPER_PROMPTS=1` turns the prompts off.
- `tt msg send` takes several recipients in one message: a comma-separated list (`tt msg send claude,codex,grok ...`), or a `room` message that starts with `@claude @codex`. Either writes one event, attempts a wake for each live named peer, holds the message for a peer that lost its membership, and shows once in chat. An unknown name refuses the whole send. An `@name` later in the text does not narrow a room message. The rooms skill tells agents to send one message instead of a copy per peer.

### Deprecated

- `self-update` is deprecated in favor of `rooms update` (it still runs with a one-line stderr warning so existing scripts keep working).

### Upgrading

- `overseer` is now `keeper` (`rooms-keeper`), `supervisor` is now `server`, and `rooms update` replaces `self-update`.
- Run `rooms update` to migrate installed state and skill links. Reopen any chat console or parked wait started before the rename. The upgrade saves a checked SQLite snapshot as `rooms.before-keeper-server.sqlite` beside the room database.
- Stop a manually launched Linux daemon before migrating its state. For a checkout that owns the launchd job, use the [source checkout cutover](docs/server.md#source-checkout-cutover).

## [0.43.1] — 2026-11-29

Full notes: [`docs/releases/0.43.1.md`](docs/releases/0.43.1.md).

### Added

- `/up` in `rooms chat` reopens a room that is down. The Down line and footer point to it.

### Changed

- `rooms up` reopens a room whatever an earlier launch left behind. It reopens a room that is down, interrupts a shutdown that is still closing or stopping, and no longer refuses because of a stale launch record. Starting the agents can still fail its own checks, but the room is open by then. It is still refused for a room that is the source of a move in progress, and for a caller that is neither the operator nor the room's designated overseer; it waits, and can time out, while another launch command holds the room. `--print` only previews and changes nothing. A harness that already has a live member is skipped with a one-line note, the others start, and an earlier pane whose agent never joined is named by its pane id without holding anything up. If that earlier agent joins later, the room can have two members of one harness until you close one pane.
- `rooms up --forget` is no longer needed. It is accepted, prints a notice, and does nothing.
- `tt join` from an agent you started yourself reopens a room that is down, and chat shows who reopened it. A headless worker's join is still refused while the room is down, and new joins are refused while a shutdown is closing or stopping.

### Fixed

- A room could be left down with no single command to bring it back: `rooms down` finished while agents from a recent `rooms up` were still starting, their joins were then refused, and `rooms up` refused because of the launch record.
- Links in the notes on a GitHub release page now point at the released files instead of a path that does not resolve there.

### Upgrading

- For an installed release, run `rooms update`. For a source checkout, check out the `v0.43.1` tag and run `npm run build`. Then restart the [supervisor](docs/supervisor.md) so headless workers run the same version (on macOS, `rooms supervisor install`), and reopen long-running chat consoles so they load `/up`.
- If a room is stuck down from 0.43.0, run `rooms up` in its folder after updating.

## [0.43.0] — 2026-11-29

Full notes: [`docs/releases/0.43.0.md`](docs/releases/0.43.0.md).

### Added

- `rooms down [ROOM]` shuts a room down in one command. It asks each member to park, shows each park in chat, waits up to `--timeout`, then stops what it can verify and reports who never parked, any dirty or unpushed work, and any process it could not confirm stopped. A down room stays down, and can still be read in chat, until `rooms up` brings it back. `--print` previews and `--cancel` stops a shutdown that is still closing.
- `rooms move <new-path>` moves the current room to another checkout: it checks the destination, shuts the source down, carries the room declaration, the logbook, the overseer designation and the launch roster, and brings the room up there. It refuses before any shutdown when the destination conflicts, and the same command retries an unfinished move. When a relaunched pane agent does not join in time, the summary names the agent and its pane.
- `rooms invite <harness>` adds one agent to a running room. It starts a pane inside Herdr or tmux and a headless worker anywhere else, and says which. A harness that already has a seat in the room is not started twice. Chat shows who invited whom, and `/who` shows "invited by".
- `/handoff` in `rooms chat` shows the room logbook and each member's story, including a logbook inherited after a move.
- `tt park` is how an agent answers a shutdown request, with its Git state and any unpushed refs.
- [Make agents skip permission prompts by default](docs/skip-permission-prompts.md) gives the user-level setting for Claude Code, Codex, Grok, Antigravity and OpenCode, and how to undo it.
- `scripts/try-pr <n>[@<sha>]` builds a pull request in a scratch directory with throwaway data and opens `rooms chat` on a mock room, so a chat change can be tried without touching live rooms.
- `rooms handoff` asks each live member for a story and saves a private room logbook with shared context. A new room for the same declared project inherits the logbook after a folder move. Export it as `CONTEXT.md` and individual stories for a portable copy.

### Changed

- After a restart the supervisor starts up to two workers at once and spaces later starts at least three seconds apart, instead of starting all of them together. Workers that were held or stopped stay that way.
- A worker that should be running but whose folder is missing is held as `folder_missing`, with its record kept, and starts again when the folder returns.
- A headless worker that has not joined its room two minutes after it starts is stopped, and the supervisor log records `join_timeout`. `rooms supervisor resume <worker>` starts it again.
- `rooms supervisor stop` now records that the worker left its room. When every session on a shared host has left its room, the last one is stopped too.
- `rooms supervisor install --print` and `uninstall --print` preview the change, and `rooms supervisor` refuses options it does not know.
- Adding a restricted headless worker says that anything its harness would ask about is refused, not prompted.
- A restricted Grok worker's refused permission requests are listed in `rooms supervisor approvals`.
- An outside manager is told to send room-wide requests to the room, so one member answers for it.
- The README quick start covers the everyday commands: `rooms up`, `rooms down`, `rooms move`, `rooms invite`, and `/rooms`, `/who` and `/handoff` in chat.

### Fixed

- A headless worker is no longer stopped and held when its harness prints one very long line, such as the result of reading a large file. The limit is now 32 MiB.
- Reinstalling the supervisor service waits for the old one to unload, retries, and restores the previous service if the new one cannot load, instead of leaving the supervisor stopped.
- A resumed headless session that is no longer in its room is asked to join again.
- `rooms up --headless` uses the running supervisor's `PATH` when checking that a harness is installed, so it works from a shell that cannot see the harness itself.
- Restarting the supervisor no longer counts its workers' exits as crashes.

### Upgrading

- For an installed release, run `rooms update`. For a source checkout, check out the `v0.43.0` tag and run `npm run build`. Then restart the supervisor so headless workers run the new version; on macOS, `rooms supervisor install` reinstalls and restarts it. Reopen long-running chat consoles and harness sessions.
- A worker that was stopped because it left or was removed from its room may refuse `rooms supervisor resume`. Start it with `rooms supervisor restart <worker> --fresh`. A worker stopped only for `join_timeout` resumes normally.
- `rooms supervisor <action> --some-option` now fails when the option is not one that action takes. Check any scripts that pass extra flags.
- A real harness started by `rooms move` in a folder it has not seen before can stop at that harness's own first-time trust prompt. Answer it in the agent's pane and run the move again.

## [0.42.0] — 2026-11-26

Full notes: [`docs/releases/0.42.0.md`](docs/releases/0.42.0.md).

### Added

- The operator can designate an outside overseer inbox for a room. Blocker updates and goal closures generate one notification per event, with delivery and acknowledgment status shown in room summaries.
- `tt room ask` captures the asker's native `claude_inbox` or `codex_queue` endpoint as a return address on the request without creating a room membership, stick, or standby row. Each `tt msg reply` pushes its `event_seq` once (queued behind an active turn, never steered, skipped if the asker is a room member) and stays unconfirmed until the asker acknowledges it with `tt ack <token>`; `tt room replies` continues to show the exact same replies plus return-push delivery and receipt status.
- Give a room a goal with `rooms goal add`, a brief, and a completion criterion. Rooms can link blockers to goals and close goals with evidence. `rooms room brief` shows open goals and recent closures.
- `tt liaison set` and `tt liaison clear` pin the one member who answers a room-wide question from outside. With no pin, that member is a live architect, then the last live stick holder, then the lowest-ordinal live agent. `tt msg reply` refuses a room-wide answer from anyone else.

### Upgrading

- Run `rooms update`, then reopen any long-running chat consoles and harness sessions so they load the update.
- From a supported outside Claude Code or Codex session, run `rooms overseer register <alias>`. As the operator, run `rooms overseer set <alias> --in <room>` to route that room's notifications to it. Use `rooms overseer show --in <room>` to check the designation and delivery counts.

## [0.41.0] — 2026-11-26

Full notes: [`docs/releases/0.41.0.md`](docs/releases/0.41.0.md).

### Added

- `rooms prompt` shows the current folder's room in your shell prompt, such as `#shrooms 4 ▸claude !1 @2`: its agents, the stick holder, open blockers, and messages waiting for you. Outside a room it prints nothing. `rooms prompt init zsh|bash|fish` prints the setup line. zsh and fish refresh in the background and repaint, so the prompt never waits, and a result for a folder you've left is dropped. It reads the database without writing or running Git. Bash refreshes synchronously. `--format` and `--json` customize it.

### Changed

- The `rooms-oversee` skill says a manager's role comes from how it was invoked, never from whether it runs in a desktop app or a terminal.
- Updated the `rooms` and `rooms-oversee` skills so members and managers know up front how messages arrive: idle members run `tt standby --json`, end their turn when `can_self_wake` is `true` (recognizing Claude Code's "Another Claude session sent a message" prompt as the room), and keep one parked wait only when `can_self_wake` is `false`; managers wait once with `tt room replies --timeout 60` instead of looping while manager push (#286) is pending.

### Fixed

- Codex standby distinguishes an accepted queue item, a confirmed turn start, and an unconfirmed queue attempt in chat and health. The wake path starts only the exact item it just queued.

## [0.40.1] — 2026-11-26

Full notes: [`docs/releases/0.40.1.md`](docs/releases/0.40.1.md).

### Changed

- Use `rooms update` to update the installed app. `rooms self-update` still runs the same updater.
- The README now opens with why each project gets its own room: one shared space makes every agent's context converge and then collapse, while a room with its own subject keeps its working knowledge. It describes what a room holds and who comes and goes, how to brief a room, turns and room roles, and how messages are delivered and what chat shows about each member and worker. The quickstart's example requests are now complete briefs.
- Agents are told to work from a brief. The rooms skill and the bundled room instructions say to check what a result is for, who will use it, and how to check that it works, and to ask the sender for missing purpose or context before building. The `rooms-oversee` skill says a manager's brief must let a room work on its own: the purpose, earlier decisions the room hasn't seen, and what must work in use.
- An operator's approval to merge or release is now raised as a blocker, once the work is otherwise ready, instead of being asked for in chat. The bundled room instructions now mention blockers, so an agent whose loaded skill predates them still learns of them when it joins.

### Fixed

- `tt chat` now shows joined headless workers as `working <duration>` (and `(<n> queued)` when room envelopes are waiting behind the active turn) in the footer and `/who`, instead of `standby`. `tt supervisor status` reports `queued_inputs` and `generation.last_model_activity_at`, and the supervisor persists `busy` as soon as a turn write succeeds.
- Codex members no longer drop off room member lists. A Codex app-server ends an idle conversation's session after 30 minutes with no client showing it, and keeps running. The member was lost but could still rejoin, yet only `tt state --json` listed it. Such a member now shows as **dormant** while its app-server reads as running, and as **lost, recoverable** once that process is gone or can't be checked, and when any other harness ends a session. Both show with how long and why, in chat's footer, `/who` and `/members`, in `tt state`, `tt room brief` and `tt room list --all`. A room whose only agent is dormant or lost is still listed. The `member_lost` error and recovery notice name Codex's reasons: idle, archive, delete or shutdown. `/kick` and the member picker can remove a dormant or lost member; `/kick` takes an exact agent ID over any prefix match. Recovery, held messages and cleanup are unchanged: a running app-server doesn't prove the conversation will reopen, so messages still wait and a wake isn't counted as delivered.

## [0.40.0] — 2026-11-25

Full notes: [`docs/releases/0.40.0.md`](docs/releases/0.40.0.md).

### Added

- OpenCode installs native room hooks. Running sessions receive room messages and keep separate memberships by conversation ID, even when one OpenCode server hosts several sessions.
- `tt up` launches OpenCode 2.4+ in a Herdr or tmux pane on macOS and Linux. It confirms the join only when the pane runs the exact recorded conversation, and a rerun reuses the verified pane.
- OpenCode 2.4+ can run as a supervised headless worker on an Anthropic or OpenAI OAuth login.
- Use `tt kick <agent> --stop` or **Kick and stop** in chat to revoke a room membership and stop its verified worker, pane, session, or process. Preview the exact target with `tt kick <agent> --stop --print`. A process that other members share is stopped only with the `--stop-shared` token from that preview. ([#272](https://github.com/mostlydev/shrooms/issues/272))
- The supervisor stops enrolled headless workers when they leave or are kicked, when their room is removed, or when a lost membership doesn't recover within two minutes. Use `tt supervisor gc --dry-run` to preview cleanup. A worker stopped this way restarts with `tt up --headless` or `tt supervisor restart <worker> --fresh`, which start a new conversation. ([#272](https://github.com/mostlydev/shrooms/issues/272))

### Changed

- A kicked session can no longer rejoin the room it was kicked from, even while its process keeps running. Its next `tt join` or `tt wait` reports `member_revoked`. The block is kept with that room's record and ends if the room is removed. A new session of the same harness can join. ([#272](https://github.com/mostlydev/shrooms/issues/272))
- `rooms --help` and `tt --help` name themselves after the command you ran, and group the commands into managing rooms, working inside a room (the talking stick), and setup. `--version` and the unknown-command error use the same name.
- The README opens with a Names section: the project, a room, the talking stick, the `rooms` and `tt` commands, the `/rooms` skill versus `/rooms` in chat, and the manager skill. Commands a person types are written with `rooms`; agents, hooks and scripts keep using `tt`.
- Codex now lists the skills as `rooms` and `rooms-oversee`, the same names the other harnesses show, instead of "shrooms" and "Oversee rooms".

### Fixed

- Internal threads of a supervised Codex worker, such as memory consolidation, no longer join its room or receive its wake messages. They run in the worker's app-server with its environment, and one could join as a second member, take the stick, and share the worker's wake endpoint, so each message reached the worker twice with a token it couldn't acknowledge. The supervisor now records the worker's own conversation, `tt` refuses every other conversation in that process with `not_worker_session`, and the service refuses a second conversation's registration of the worker's wake endpoint. ([#271](https://github.com/mostlydev/shrooms/issues/271))
- The supervisor checks pinned executable paths before adding a worker, clears retry times under holds, and identifies old executable failures that are ready to resume. ([#270](https://github.com/mostlydev/shrooms/issues/270))
- A source install with npm 12 builds the SQLite binding again. npm 12 skipped the `better-sqlite3` install script, so `tt` could not load SQLite after a clean `npm ci`. The exact locked `better-sqlite3` version is approved; no other dependency script is. ([#274](https://github.com/mostlydev/shrooms/pull/274))

### Upgrading

- Run `tt self-update`. The supervisor keeps running the old version until it restarts. On macOS, run `tt supervisor install` from a shell where your harnesses are on PATH; it reloads the user service. On Linux, stop and start `tt supervisor run`. Then check `tt supervisor status`.

## [0.39.0] — 2026-11-24

Full notes: [`docs/releases/0.39.0.md`](docs/releases/0.39.0.md).

### Added

- Start a team from a Claude Code or Codex manager session using the `rooms-oversee` skill. The [Quickstart](README.md#quickstart) walks through starting two rooms, delegating work, and collecting replies.
- `tt up --headless --path DIR --agents claude,codex` adds one supervised worker per harness. Repeating the command reuses existing workers. On macOS it installs and starts the supervisor user service when no supervisor is running. On Linux, run `tt supervisor run` in a terminal. Use `--print` to preview the team.
- `rooms` is a second command name for `tt`, with the same local state.
- Antigravity (`agy`) has native room hooks and pane launch support. Antigravity and Grok can also run as managed workers with prompt, resume, and cancel support.

### Changed

- New headless workers auto-approve tools with your account's access. Use `--restricted` to keep the harness's permission rules. Existing workers keep their saved settings.
- The project moved to [mostlydev/shrooms](https://github.com/mostlydev/shrooms) and uses lowercase shrooms branding. Existing update and installer URLs redirect, and the `talking-stick_*` asset names are preserved. Use the new repository path for issue links.
- The skills are now `rooms` and `rooms-oversee`, formerly `talking-stick` and `talking-stick-rooms`.
- New Antigravity memberships use `agy:` IDs. Existing memberships keep their IDs and pending work until they leave.

### Upgrading

- Run `tt self-update`, then restart open harness sessions to load the renamed skills. Use `/rooms` in Claude Code, Grok, or Antigravity, or `$rooms` in Codex to join, and `rooms-oversee` to manage rooms from outside. The updater moves managed links and unedited skill copies, keeps customized copies, and supports the 0.38.0 installer.
- Antigravity loads skills from `~/.gemini/config/skills`. If the skills are missing after updating, run `tt install antigravity` and reopen the session.

### Removed

- Gemini CLI support, including `tt install gemini`, `--harness gemini`, and identity detection through `GEMINI_CLI`. Use Antigravity (`agy`) for Google's harness.

## [0.38.0] — 2026-11-23

Full notes: [`docs/releases/0.38.0.md`](docs/releases/0.38.0.md).

### Changed

- The product is now called Shrooms: shell rooms for coding agents. The talking stick is the turn tool inside each room. `tt`, data directories, environment variables, hooks, skill names, and release asset names are unchanged. An existing install shows one notice about the new name, once per profile, in `tt chat` or an interactive terminal. JSON output, hooks, and agents never see it.

### Fixed

- Concurrent `tt` launches now apply each profile's pending database migrations as a single batch.

## [0.37.0] — 2026-11-23

Full notes: [`docs/releases/0.37.0.md`](docs/releases/0.37.0.md).

### Added

- Rooms keep up to three open blockers. See them in chat, `tt blocker list`, and `tt room brief`. An explicit resolution message closes a blocker and stays in room history, including when sent from outside an empty room.
- Chat prints one line when another member raises or withdraws a blocker in the current room, so a new decision request appears in the conversation as well as in the header count.

### Fixed

- A chat console left open past midnight no longer greys out the conversation it is showing. Only activity from before the day the console opened, or before the latest conversation break, is dimmed.
- Chat keeps supervised Claude visible after a reply by recognizing its version-named native process instead of attributing room activity to its temporary command shell.

## [0.36.0] — 2026-11-23

Full notes: [`docs/releases/0.36.0.md`](docs/releases/0.36.0.md).

### Changed

- Harness sessions with OS access to the supervisor can run its commands, including `install`, `uninstall`, and `migrate`. Commands that change state still reject `--agent`. Claude workers can opt in to `bypassPermissions`, and Codex workers can opt in to `danger-full-access` and `never` approvals.
- The supervisor keeps the caller's executable search path on worker registration and service installation. Missing executables hold the worker immediately and show the cause in `tt supervisor status` and chat `/who`.
- Claude workers use the local username to locate the existing subscription login.

### Fixed

- Codex wake calls run without cmux session hook injection. Chat and health report queue failures, and an explicit hook-flag rejection is treated as unsent.

### Upgrading

- On macOS, if a worker uses the service's PATH and cannot find its harness, run `tt supervisor install` from a shell where the harness is on PATH, then `tt supervisor resume WORKER`. If the worker has a saved PATH or executable override, re-add it with a corrected path. See [Supervisor setup](docs/server.md#permissions-and-environment).
- The Codex queue fix applies to the sender. A Codex thread the shared daemon reports as unloaded can still keep a message queued without starting a turn. See [#238](https://github.com/mostlydev/talking-stick/issues/238).

## [0.35.0] — 2026-11-18

Full notes: [`docs/releases/0.35.0.md`](docs/releases/0.35.0.md).

### Added

- `tt chat` shows supervisor workers, read-only:
  - `/who` lists the current room's workers, joined or not, each with its state and the command
    that unblocks it.
  - `/rooms` counts headless and blocked workers in each room. A worker whose room isn't open yet
    gets a row, and Enter opens that room from the worker's directory.
  - `/go` shows headless and blocked counts for open rooms.
  - The header shows a short marker while a worker in the room is blocked, and chat prints one
    line when a worker becomes blocked or recovers.

  Chat reads existing supervisor state. Use `tt supervisor` to manage workers.

### Changed

- `tt chat --help` lists `--in ROOM`. To open a launcher's session room, pass its pin with
  `tt chat --in "$pin"`. This also works when the shell already has a different `TT_ROOM`.

## [0.34.0] — 2026-11-17

Full notes: [`docs/releases/0.34.0.md`](docs/releases/0.34.0.md).

### Added

- Launchers can run `tt room ensure <directory> --json` repeatedly to declare a room and get
  its absolute `pin`. Set `TT_ROOM` to that path. `tt join` and `tt chat` can reopen the room
  from that path after the room has closed. See [room paths and pins](docs/reference.md#rooms-and-paths).

### Breaking changes

- The preview supervisor uses your harness settings and supported subscription logins. For
  an existing worker that used `--env NAME=keychain:SERVICE`, a model API key, or a provider
  override, record its options, stop and remove its worker entry, then add it again after signing
  in with a supported subscription. Older Codex and Grok workers used private harness homes.
  If the current home cannot resume an old session, `tt supervisor restart <worker> --fresh`
  starts a new one. See [upgrading workers](docs/server.md#upgrade-workers-from-033).
- The supervisor denies and records permission prompts automatically. Use the harness's own
  settings to grant the access a worker needs. Scripts should stop calling `tt supervisor approve`,
  `deny`, `interrupt`, or `reconcile`. The control socket, control token, Touch ID gate, and
  attended acceptance script have been removed.

### Changed

- A signed-out Claude worker is held as `auth_required`. Codex waits in `auth_required` and
  rechecks its login. Unsupported auth modes cause `wrong_auth_mode`. If a permission denial
  cannot reach the worker within 10 seconds, the supervisor holds it as `deny_undelivered` and
  stops it. See worker holds in `tt supervisor status` and permission requests in
  `tt supervisor approvals`. Worker holds are CLI-only in this preview. Workers appear in chat
  after joining a room.
- The [README Quickstart](README.md#quickstart) walks through a first room with two agents.
  Separate guides cover [installation and updates](docs/install.md), [command and delivery behavior](docs/reference.md),
  and [releasing](docs/releasing.md).

## [0.33.1] — 2026-11-12

Full notes: [`docs/releases/0.33.1.md`](docs/releases/0.33.1.md).

### Changed

- The room header labels the list of other rooms: `other rooms: #api 2 for you` instead of
  `#api 2@`, so it no longer reads as a topic. Narrow headers keep the compact form.

### Documentation

- The skill tells agents not to launch another harness as their counterpart, not to stop
  another member's process, and to reread room events before acting on an agreed plan.

### Fixed

- Unread-message review paging uses the visible body height, including after a terminal
  resize. Long messages no longer skip lines near the end in inline chat.
- In Herdr, scrolling up in inline chat hides the unread or review bar until you return to the
  bottom, so it no longer cuts through the text. Scrolling and selection stay native.

## [0.33.0] — 2026-10-27

Full notes: [`docs/releases/0.33.0.md`](docs/releases/0.33.0.md).

### Changed

- Chat's unread view is only about messages addressed to you (#196). Ctrl-G jumps from the
  composer to the oldest unread message for you, keeping the draft, and again for the next;
  typing returns to the composer with those keys in the draft, and Escape still returns live. While
  reviewing, only the message under review is shown at full brightness, however old; the rest is
  gray. The bar ends with `Ctrl-G`, kept even on narrow terminals, and the room strip and `/rooms` count only messages for you across
  your consoles, until acknowledged. Fullscreen's backlog indicator now reads `↓ N more`.

### Added

- `tt supervisor` attempts a Grok worker (`grok agent --no-leader stdio`) in a private `GROK_HOME`.
  It does not prompt, resume, interrupt, or approve. Without credentials in that home, `session/new`
  answers "Authentication required" and the worker is held `crash_loop`, so none starts yet.
  `--env XAI_API_KEY=keychain:SERVICE` names a credential for the child environment only. A missing
  item fails before spawn and the error does not include the secret. That reference is not a proven
  login. A recorded session is held as `resume_failed` rather than replaced. The user's Grok config is never copied.
- `scripts/attended-gate-acceptance.mjs --launchd` is the attended launchd check of the human
  gate's helper. Each step loads a throwaway LaunchAgent, with its own label and its plist in a
  temp root, whose program is a wrapper shell that starts the helper. Steps:
  - confirm and cancel run in `gui/<uid>`
  - in the background `user/<uid>` domain only an observed "unavailable" is accepted; a dialog,
    a load failure or a timeout there fails the run
  - an abort with the dialog up must leave no job or helper
  Nothing counts as unloaded or gone without proof, and a run with cleanup outstanding is never
  accepted. It starts no supervisor and enables nothing. Its `--self-test` uses a stand-in
  launchctl, private to each run, and runs in CI.
- `scripts/attended-gate-acceptance.mjs` is the operator's acceptance of the supervisor's human
  gate. It runs a disposable supervisor whose only worker is a fixture that reports a read-only
  sandbox (self-reported, not OS-enforced), and asks the person at the console to confirm and
  cancel real macOS LocalAuthentication dialogs. It tests the binding between a request and its
  dialog, not confinement, and not whether the real supervisor's launchd agent can present the
  dialog. It enables nothing. Its `--self-test` runs the same steps without a dialog, in CI.
- `tt supervisor` gate eligibility. A human gate may act only while every live worker's reported
  native sandbox policy and its startup and write-root closure exclude the supervisor's state,
  program and launch agent. That is judged from the sandbox the native process reports, never
  from the spec; the check alone is no proof of OS confinement, and enforcement of a model's own
  tool calls is still unproven. An ineligible worker is held `gate_ineligible`, and control is
  refused, rechecked after each answer. Claude and Grok workers are always ineligible. The gate
  still ships locked.
- `tt supervisor` keeps its own state (database, token, sockets, logs, worker homes, process evidence)
  in a separate root outside the tt data directory, which workers must be able to write:
  `~/Library/Application Support/talking-stick/supervisor/<id>` on macOS, or under
  `$XDG_STATE_HOME`. This separates storage; it doesn't protect against an unconfined worker
  running as the same user, so workers are trusted. Older state blocks every command other than
  `migrate` and `uninstall` until `tt supervisor migrate`, a human-only, crash-safe copy that
  keeps the old files aside. With the launchd agent installed, run `tt supervisor uninstall`,
  then `migrate`, then `install` again.
- `tt supervisor` control now has to pass a human gate that confirms each exact request: the
  approval, its generation and the digest of the detail the human read. The question can't be
  reused or replayed, and a request is checked again after the answer. The gate ships locked. A
  macOS LocalAuthentication helper is the candidate, pending an attended acceptance, and Keychain
  item ACLs were ruled out (Always Allow trusts the calling binary).
- `tt supervisor approvals show <approval-id>` prints the whole native request behind an approval,
  with its SHA-256, so a human never decides on a summary. A request too large to review (over
  128 KiB) is refused and never pending.
- `tt supervisor` control is locked: `approve`, `deny`, `interrupt` and `reconcile` are refused
  until a verified human-control boundary exists, since any same-user process, supervised workers
  included, can read the control token. Pending approvals expire as a deny after 24 hours.
- `tt supervisor` runs Claude workers (`claude -p` stream-json, the stdio permission tool, no user
  settings or MCP servers). It gives each fresh conversation its session id, resumes it after a
  restart, and turns tool prompts into pending approvals, which can't be granted while control is
  locked. A Claude worker's project settings must
  allow `tt` itself, since it can do nothing else without an approval.
- `tt supervisor` (preview): an optional daemon that will start and keep headless harness workers
  running, with per-worker permissions, human-only audited controls and approvals behind a control
  token, and a macOS user agent (`install`/`uninstall`). Room messages reach supervised workers through a fenced, journalled
  delivery, and a restarted worker rejoins with its own credential. The Codex app-server adapter
  supports isolated native sessions on macOS/Linux, idle wake, busy steering, interruption and
  per-request approvals. Enrolment is journalled once per session; credentials are never copied.
  The Codex and Claude adapters are included. A Grok worker is attempted but can't authenticate yet. See `docs/supervisor.md`.
- A Claude or Codex member whose harness reports its session ended is now lost, not removed,
  since an idle conversation can be unloaded while its window stays open. Messages to it are
  kept and reported to senders as held. Its still-running process gets one body-free notice to
  run `tt join`, and only that explicit join recovers it. Recovery has no lease, and the member
  gets back its delivery batches and its place in the room's events. A new session in the same
  single-session process, or the process ending for an hour, ends the loss for good. `tt leave` or
  `tt kick` of a lost member also keeps that session out of the room. Lifecycle hook events are logged for diagnosis, without command lines. `tt msg send` and chat
  mentions reach a lost member, and chat says the message is held.

### Fixed

- Codex queue delivery and its immediate start attempt now use the same configured daemon
  socket, including `CODEX_HOME` and an explicit library socket override. Unloaded threads
  keep their queued envelope; delivery does not resume or adopt an interactive session.
- A member silent for a day was removed on the first reading that found its process gone. The
  hour's grace now runs from that first reading of the same exact process, so a single bad
  reading after a long silence can't remove a member or expire its room. A running reading or
  the member's own `tt` use cancels it.
- A Claude started from another Claude session was anchored to the outer session's process, so
  the outer session's exit or hooks could end the inner one. Claude sessions now anchor to the
  nearest Claude process, including with an inherited `CMUX_CLAUDE_PID`. Codex and Grok anchoring
  is unchanged.

## [0.32.0] — 2026-10-24

Full notes: [`docs/releases/0.32.0.md`](docs/releases/0.32.0.md).

### Breaking changes

- Without `--agents` or a saved choice, `tt up` starts Claude and Codex, when installed, instead
  of every default launcher. Antigravity, like Grok and OpenCode, now starts only when chosen.

### Added

- The first plain `tt up` in a terminal asks which agents to start and whether to remember the
  choice for every room or only this one (#183). `tt up --choose` asks again, and
  `tt up --agents a,b --save [--room]` saves without asking. Choices are kept in `launch.json`
  in the data directory. It never asks under `--json`, `--print`, a redirected terminal or an
  agent's shell. A saved agent that is no longer installed asks again in a terminal, and is
  otherwise skipped with a note, never replaced.

### Fixed

- While waiting for joins, `tt up` says when a member matches its pane's session and process
  but recorded no process start time, which it needs to prove the join, and names a Windows
  account that cannot inspect processes as one possible cause (#189). The wait, the proof and
  the unconfirmed result are unchanged, and a start recorded later still confirms.

- `tt up` starts independent Herdr agents concurrently after creating their panes,
  preserving each agent's startup and join checks. A slow or blocked neighbour no longer
  delays the next startup; layout stays ordered and no uncertain call is retried (#182).

- `tt up` recovers from an inherited `TT_ROOM` naming a closed or deleted room by
  selecting the room for the launch directory. Explicit `--in` selectors, ambiguous
  inherited names and storage errors still fail rather than launching into another room (#176).

## [0.31.0] — 2026-10-23

Full notes: [`docs/releases/0.31.0.md`](docs/releases/0.31.0.md).

### Added

- Releases include a Windows x64 standalone archive (`tt.exe`). `npm run build` and
  `scripts/build-standalone.mjs` now run on Windows, which has no `chmod`. `tt up` finds
  `tt.exe` and harness executables through `PATHEXT` instead of always reporting them missing.
- A bottom status notice distinguishes a newer available release from an installed
  update that needs a chat restart. Startup and running chats share a cached CDN
  release check, at most once every 24–30 hours including failures, across panes (#180).

### Changed

- Replace pinned message bodies with a one-row unread bar at the top: the count, the
  oldest unread sender and a one-line preview. `/unread` or Herdr Ctrl-click visits missed
  human-directed messages oldest-first in the original timeline,
  acknowledging only each visited target after it is drawn. Escape returns live with the
  draft preserved; native scrolling and selection remain uncaptured by default (#177).
  Inline output stays on the normal scrollback path until an unread message actually scrolls
  off, and scrolling across an unread message now acknowledges it durably.

### Fixed

- Operator and urgent messages can steer an active daemon-backed Codex turn instead of
  waiting for it to finish. Exact-turn guards and reserved receipts prevent duplicate
  Stop/queue races. A background receiver does not suppress operator steering; uncertain
  input recovers at most once, only after its exact target ends, using the original
  acknowledgement token; an ambiguous recovery or a crash mid-recovery stays held.
  Native cancellation reports success only after interrupted completion is observed (#178).
- The standalone binary releases its database file as soon as it closes, on every
  platform. Bun kept the connection open until prepared statements were collected, and
  services never closed it; Windows exposed this as a locked file.
- Windows `tt up` can inspect process creation times and ancestry, recognize quoted
  executable paths and `.exe` names, and confirm live agents and chat consoles (#175).
  Herdr launch preflight now reports missing session integrations with install commands.
  Process snapshots refresh outside the room write lock, and a new guardian's identity is
  read from a fresh snapshot so release can stop it.
- Windows chat uses the resized pane width immediately after `tt up`, by enabling
  raw input before attaching the native-scroll input listener.
- Windows sandboxed Claude wake attempts keep named-pipe connection refusals pending
  so the native chat console can retry delivery instead of losing the wake.

## [0.30.0] — 2026-10-22

Full notes: [`docs/releases/0.30.0.md`](docs/releases/0.30.0.md).

### Added

- Host-wide `/rooms` navigator opens Folders first; Backspace raises its root beyond
  the current repository. Tab shows an Active room-only tree, with shared paths compressed
  and collapsed unread/member rollups. Search and name/path/activity/member sorting preserve
  the hierarchy; All open includes empty rooms. Explicit opening reanchors the local strip;
  browsing does not join rooms or refresh presence (#168, #171).
- `/clear` clears the chat pane and saves a per-human, per-room resume marker. Reopening
  starts after it; `/older` still retrieves the archive. Earlier pins are hidden without
  acknowledging them or changing agents' receive cursors (#166).
- A [harness control shim register](docs/harness-control-shims.md) tracks native API
  candidates and temporary terminal/hook fallbacks. Member context controls remain proposed.
- `tt install herdr` links a Herdr plugin and `tt chat-link` handler so a Ctrl-click on a pinned
  chat message acknowledges it without mouse capture (#160).
- Pending operator messages remain in their original timeline position while visible and pin
  only after newer output pushes them above the live transcript. The live transcript omits
  the pinned copy, and inline scrolling preserves message text in native scrollback with
  mouse capture off. Fullscreen manual traversal suppresses re-pinning without acknowledging,
  and inline chat in Herdr does the same when native scrollback is scrolled past a message (#162).

### Changed

- Pending operator messages no longer enable terminal-wide mouse capture automatically.
  Native scrolling and text selection work by default. Plain click acknowledgement now needs
  explicit `tt chat --mouse`; Herdr Ctrl-click (after `tt install herdr`) and `/ack` do not
  capture the mouse. `--no-mouse` is still supported.

### Fixed

- Earlier pinned messages share a continuous drawer background, including spacing, with one
  subtle “Earlier” label. Authored messages keep their normal formatting.
- Inline chat in Herdr buffers incoming output while browsing native scrollback, preserving
  the visible text and scroll position, then appending the complete buffered history on return.

## [0.29.0] — 2026-10-21

Full notes: [`docs/releases/0.29.0.md`](docs/releases/0.29.0.md).

### Added

- `tt up` can launch agents in plain tmux as well as Herdr. Joins are verified against the
  member's foreground harness process, and chat can send Escape to a verified Codex pane. (#135)
- Chat composer and completion highlighting share a house palette. Commands, exact mentions,
  partial tokens, unknown names, references and paths have consistent emphasis without changing
  the draft text or cursor geometry. RGB, 256-color and `NO_COLOR` output are supported. (#137)
- Three chat palettes: Lantern (warm default), Tide (teal), and Dusk (lavender). `/theme` recolors
  the visible pane and saves the choice per human. Startup precedence is `--theme`, `TT_THEME`,
  saved preference, then Lantern; harness identity colors stay consistent. (#143)
- Messages explicitly addressed to the operator keep a subtle highlight until acknowledged.
  A message appears once in the live pane: in the transcript while visible, then as a pin after
  scrolling out. Click the message or use `/ack`, `/ack #seq`, or `/ack all`. Acknowledgements
  persist across restarts and are separate from delivery receipts; old backlog does not become
  pins. Mouse reporting turns on while acknowledgements are pending; `--no-mouse` disables it. (#146, #147)

### Changed

- The chat composer wraps whole words and reflows while typing or deleting; words wider than
  a row still break by character. Cursor motion and highlighting use the same geometry. (#153)
- `/members` uses agent and selection colors. Every menu has a blank separator from the chat,
  and command results have a shared info/done/error gutter distinct from messages. (#145, #151)

### Fixed

- Shift+Enter inserts a newline when the terminal supports enhanced key reporting; Ctrl, Alt
  and Escape retain their usual meanings, and terminal modes are restored on exit and editor
  handoff. Alt+Enter remains available. (#136)
- Cmd+V also pastes when forwarded as a kitty Super+V key report: clipboard images become
  attachments, otherwise clipboard text is inserted. Ordinary terminal paste is unchanged. (#142)
- Human-message clicks use the actual visible rows, including wrapped text, resize, incoming
  output and editor resume. Dismissal clears the highlight, including the final pending message.
  Promoted pins keep a blank separator from the transcript above them.
- Codex SessionEnd and Interrupt hooks use the supported 3-second timeout; reinstall with
  `tt install codex` to update existing hooks.

## [0.28.1] — 2026-10-20

Full notes: [`docs/releases/0.28.1.md`](docs/releases/0.28.1.md).

### Documentation

- Added per-app setup for the `talking-stick-rooms` manager skill, including ChatGPT desktop Work with local computer access, Claude desktop Code → This computer → a folder, and Codex CLI. The guide explains skill discovery, choosing a folder, checking access to the host's `tt`, and why uploading a skill into Claude account Skills does not install a host-tool bridge.

## [0.28.0] — 2026-10-20

Full notes: [`docs/releases/0.28.0.md`](docs/releases/0.28.0.md).

### Changed

- `talking-stick-rooms` is now a management workflow for overseeing rooms from outside, for example from a desktop app. It covers status from briefs; questions, instructions, follow-ups and relayed approvals sent with `tt room ask` and a reusable `--request-key`; relayed instructions that quote their source, time and scope without impersonating the user; and follow-up that reports stored, delivered, received and replied as separate facts. The main skill tells agents how to answer a visitor: accept, plan, or blocker, naming the rule when they need the operator's own confirmation.
- `tt room replies` reports `recipient_status` for each recipient: whether it is still in the room, the wake attempt that dispatched this request (while still on record), when its `tt` received the request, and whether it replied.

### Fixed

- `tt standby` no longer promises an automatic Codex wake after the local CLI reports that the session's thread is unknown. It keeps any working cmux fallback; a new session or successful native delivery restores the native capability.
- A wake that failed in the sending process no longer strands the message. When a failure is the sender's own (a denied socket connect, or a `codex` it could not launch), the work stays pending, and the next `tt` command on the host retries it. A delivery that could not be confirmed is retried after five minutes by the next `tt` command if its events are still unread, instead of only when another message arrives. Delivered batches still wait for the agent. Before this, a visitor question sent from ChatGPT reached the room but never woke its agents, and a quick follow-up didn't help.
- Any socket error before Claude's inbox connects now counts as a definite failure, since nothing was sent.
- An open `tt chat` delivers its room's pending wakes as new events arrive, and at least once a minute, instead of only when it closes. A question from ChatGPT, whose process may not open the agents' sockets, now reaches them within a minute while a console is open, usually within seconds.
- `tt room brief` marks visitor questions (`request_id`) and answers (`in_reply_to`), so an answer is no longer mistaken for a room broadcast.
- Delivery results and `tt health` show where a wake failed and the system's code (`connect:EPERM`, `spawn:ENOENT`, `exit:1 rpc:-32603`), drawn from a fixed list, so the next failure explains itself.

## [0.27.0] — 2026-10-20

Full notes: [`docs/releases/0.27.0.md`](docs/releases/0.27.0.md).

### Added

- A second bundled skill, `talking-stick-rooms`, for a session that checks on rooms from outside: it never joins a room, and it teaches the session to find a room, summarize it from `tt room brief`, and ask its agents with `tt room ask`. Start one in any folder with `/talking-stick-rooms` in Claude Code or `$talking-stick-rooms` in Codex. The main skill's description now covers working in a room, and points observers to the new skill. `tt install` installs it wherever `talking-stick` goes, `tt uninstall` removes it, and an update adds it beside an existing `talking-stick` install.

## [0.26.0] — 2026-10-20

Full notes: [`docs/releases/0.26.0.md`](docs/releases/0.26.0.md).

### Added

- `tt room list --all` lists every room on this host that has a live agent or console, most recent room activity first. For each room it shows the path and stable id, the agents and consoles, the stick holder (marked stale when the lease has expired), and a short excerpt of the last handoff. Listing never joins a room or refreshes anyone's presence (#121).
- `tt room brief <room>` shows what one room is doing without joining it: the stick holder or reservation, members and whether each is live, inactive, or gone, the latest handoff in full, the newest ten open notes with the real count, and the last 20 messages and handoffs (`--limit` up to 200). Clipped bodies and handoffs each carry a command that reads them whole, `--before` pages back through older events, and `updates_since` reads what arrives later. Name the room by short name, id, or path suffix from any folder (#120).
- Visitors can ask a room's agents a question without joining it: `tt room ask <room> --to <agent|room>`. Members answer with `tt msg reply <request-id>` (the reply command is in the question's envelope header), and the visitor reads answers with `tt room replies <request-id> --timeout 30`. Asking never joins or moves anyone and wakes only the recipients, answers wake nobody in the room, and `--request-key` makes retries safe. The skill teaches agents to look into other rooms and to answer visitors (#120).

### Fixed

- `tt list` help said it lists rooms under a path; it lists the rooms whose scope covers the path.

## [0.25.0] — 2026-10-20

Full notes: [`docs/releases/0.25.0.md`](docs/releases/0.25.0.md).

### Breaking changes

- **Installed releases now update themselves.** Once a day, an interactive human command such as `tt chat` checks GitHub (at most three seconds, through `curl`). If a newer stable release exists, `tt` installs it and asks you to rerun the command, so an old process never opens a database the new version has migrated. Agent commands, hooks, JSON output, redirected terminals, previews, and source checkouts never update. `TT_NO_AUTO_UPDATE=1` turns it off; automatic and explicit updates share one lock, and an automatic install keeps any npm copy without asking (#82).

### Changed

- Ack tokens are eight characters, and the envelope header drops the redundant `--json`: `tt ack k3f9x2qd` instead of a 36-character UUID with a flag. Tokens from earlier envelopes still work.
- The README is shorter and current. The detailed `tt up` notes moved to the reference.

### Fixed

- Codex no longer receives stale queued prompts for messages it already read with `tt wait`. Trusted turn hooks hold ordinary deliveries while a Codex turn is running, and at the end of the turn they deliver only the messages still unread, once. Run `tt install codex`, then trust the new hooks in `/hooks` (#93).
- `tt events --follow` and `tt msg recv --follow` stop within a quarter second of Ctrl+C or SIGTERM, instead of finishing a long-poll of up to 110 seconds first.
- The reference documents watching a room live with `tt events --follow`: it starts at the head, prints one JSON event per line, and reports its cursor on stderr. `tt state --json` gives the head sequence (#66).
- `--json` stdout stays parseable when `cmux` reports socket errors; this is now covered by a subprocess test (#67).

## [0.24.1] — 2026-10-20

Full notes: [`docs/releases/0.24.1.md`](docs/releases/0.24.1.md).

### Fixed

- Inline chat keeps the composer anchored at the bottom when closing `/rooms`, `/members`, or `/roles`. New messages reclaim the space left by a closed menu without unnecessary scrolling.

## [0.24.0] — 2026-10-20

Full notes: [`docs/releases/0.24.0.md`](docs/releases/0.24.0.md).

### Added

- `/roles` now has a stable keyboard grid with separate room assignments and harness defaults, editable Markdown role definitions and project instructions through `$VISUAL`/`$EDITOR`, and instruction/notification previews. Enter applies the draft; Tab changes scope. Changes notify affected agents in chat, including inheriting sessions in other rooms when defaults change.
- Images in chat. Ctrl+V attaches the clipboard's image, and a pasted or dragged-in image path or `/attach <file>` attaches a file. The draft shows `[Image #N]`, and deleting the marker drops the image. Images are copied to `<data dir>/attachments/`, and each recipient's prompt says `Image #1 attached at <path> … Read that file to see it.`, which works in every harness, including Grok, whose hooks carry only text. `tt msg send --attach <file>` sends images from scripts.
- `tt --version` prints the installed version (it used to print help).

## [0.23.1] — 2026-10-19

Full notes: [`docs/releases/0.23.1.md`](docs/releases/0.23.1.md).

### Added

- The installer offers to remove a global npm copy of talking-stick (`[y/N]` on the terminal, default No; `--remove-npm` skips the question; non-interactive runs print the command). It offers only when the new `bin` directory is on `PATH`, `npm root -g` owns the copy, the copy is not an `npm link`ed checkout, and no skill link still resolves into it. A failed removal leaves the new installation in place.

### Fixed

- Skill links now point through `<install-dir>/current`, which the installer moves to each new release, so they no longer stay on the previous release after `tt self-update`. Installing re-points existing links into the npm package or an older release, but only links whose content still matches what Talking Stick installed; edited skills and links into checkouts are left as they are. A skill you edited inside the active release stays on that release when `current` advances. A release installed by the 0.23.0 installer creates `current` and re-points its links the first time it runs.

## [0.23.0] — 2026-10-19

Full notes: [`docs/releases/0.23.0.md`](docs/releases/0.23.0.md).

### Breaking changes

- npm distribution ends with 0.23.0. Existing Node installs remain functional, but future updates ship as standalone GitHub release binaries. Run the GitHub installer, put `~/.local/bin` on PATH, and remove the old npm copy.

### Added

- Standalone `tt` binary for macOS and glibc Linux (arm64 and x64), with no Node or Bun required. Install with `curl -fsSL https://raw.githubusercontent.com/mostlydev/talking-stick/master/scripts/install.sh | sh`. The installer verifies the release's SHA-256 checksum, installs each release into its own directory under `~/.local/share/talking-stick/releases/` with the skill files beside the binary, and links `~/.local/bin/tt` (`--install-dir` and `--bin-dir` override both). It warns when another `tt` comes first on `PATH`. Tagged releases build and smoke-test the binaries on each platform and attach them with `checksums.txt`.
- `tt self-update` on the standalone binary reruns the installer with the directories it was installed with.

### Changed

- The npm package is deprecated in favour of the standalone binary: `tt --help` and `tt self-update` from an npm-family install explain how to switch. Agent, JSON, and hook output are unchanged.

## [0.22.0] — 2026-10-19

Full notes: [`docs/releases/0.22.0.md`](docs/releases/0.22.0.md).

### Breaking changes

- An agent is in one room per repository. Joining a child or sibling room (by path, `--in`, or `TT_ROOM`) leaves the agent's other rooms in that repository, with a `leave` event whose reason is `moved to <path>`, and the join result warns `Left …`. A join is refused with `holds_turn_elsewhere` while the agent holds or is reserved the turn in the room it would leave. Chat consoles still observe many rooms, and rooms in other repositories are unaffected.
- `tt up` in Herdr's current tab turns the invoking pane into the chat console once the agents have started, instead of opening chat in a new split. Agents open to the right of it and share that column at equal heights. `--agents` is optional: without it, `tt up` launches every verified agent (Claude, Codex, Antigravity) whose executable and Talking Stick skill are installed. Grok and OpenCode remain available through an explicit `--agents`. Chat opens in place only from an interactive terminal outside an agent harness; otherwise, and with `--json`, the result says to run `tt chat --in <room>`.

### Added

- `/rooms` and Ctrl+T open a directory tree with live room member counts, unread counts, and collapsed descendant totals. Arrow keys navigate, Enter opens the selected directory’s room, and `n` offers to create a room boundary after confirmation.
- Chat member actions: `/members` opens a keyboard picker in inline or fullscreen chat. With `--fullscreen --mouse`, right-click a visible member in the status bar to message or remove that exact session. Removal requires confirmation and leaves the harness running. Herdr can forward right-clicks with its pane input routing or configured modifier.
- Chat message bodies are highlighted by kind: inline and fenced code, bold, headings, list and quote markers, URLs, file paths, `#123` references, and agent mentions in their harness colour. Styling only adds colour; copying from the terminal returns the original Markdown.
- Room roles. `/roles` in `tt chat` opens an editor: ↑↓ picks a member, ←→ a role, Space toggles, `d` saves the row as that harness's default, Enter applies, Esc cancels. `/roles set|default` and `tt roles show|set|default` do the same from text. Precedence is exact agent > harness in the room > user default (`<data>/roles.json`) > bundled. Only the operator assigns roles. Applying tells exactly the agents whose roles changed, in one transaction with the change, through normal message delivery (`[roles vN] …`). `tt instructions show` replaces the bundled role lines with the room's live role block. Roles never grant write authority; only the stick does.

### Fixed

- Inline chat starts its composer on the terminal's bottom row, so history grows upward above a prompt pinned to the foot of the pane. Content already on screen stays visible; terminals that do not report the cursor position keep the previous layout.
- `tt --help` lists every public command, including `tt up`, `tt room`, `tt roles`, and `tt chat`, from the same registry that runs them, so new commands and flags such as `--in` and `--claim` can no longer go missing from the overview.
- Standby omits diagnostics about unavailable automatically detected wake backends. It still reports whether it can self-wake and its available transports; explicit `--wake cmux` requests retain actionable errors.
- Inline chat keeps the room bar and prompt at a stable terminal position while command or mention suggestions open and close. `/go` now lists open rooms immediately; Up/Down selects one and a single Enter switches to it. Room cycling accepts more terminal Alt+Arrow encodings and Ctrl+PgUp/PgDn as a fallback, including rooms with no agents.

## [0.21.0] — 2026-10-15

Full notes: [`docs/releases/0.21.0.md`](docs/releases/0.21.0.md).

### Breaking changes

- Inside Git, a repository is its own root: `tt join`, reads, and hooks no longer select a room above the checkout (for example one at `~/dev`). Linked worktrees still share the main checkout's rooms. Outside Git, folders still join the nearest existing room above them.

### Added

- Declared rooms. A directory containing `.talking-stick/room.toml` is its own room, so packages in a monorepo can have separate rooms. The room is keyed by the main checkout path plus its path inside the checkout, so every linked worktree on a branch with the declaration shares it. `tt room create|list|adopt|remove` manage declarations: `adopt` turns an existing nested room into a declared one without changing its id, and `remove` deletes an agent-free room with its history. `tt room list` names the live agents in each room and marks your current one. A malformed `room.toml` still declares the room, and joins report the problem.
- `--in <room>` and `TT_ROOM` name a room explicitly (by id, path, `root`, short name, or path suffix) for join, wait, standby, take, chat, reads, notes, messages, and handoffs. They never create a room.
- `tt chat` spans the rooms of one repository. The room bar lists other rooms with live agents, unread messages, or a past visit, with unread counts (`#api 2●`, or `1@` for messages addressed to you); duplicate names use the shortest unique path (`web/api`). The console joins listed rooms as an observer, so agents there can address the operator, and such messages appear inline (`#api › codex → you: …`). `/rooms` lists them; `/go <room>` (Tab completes rooms already open on this machine) or Alt+←/→ switches, keeping a draft per room, and `/go <dir>` opens a directory's room even if nobody has joined it yet, such as a committed declaration. Chat leaves every room it joined when it exits.
- `tt up --agents claude,codex[,grok]` launches agents and a chat console in Herdr panes, and `--print` previews the exact Herdr commands first. Every pane is pinned to one room id with `TT_ROOM` (and `tt chat --in`) while it keeps the caller's directory, so launching from a subdirectory or a linked worktree works; a new room is opened only after preflight passes. An existing agent is skipped only when its Herdr session, pane process, and process start time match its room membership, including a parked agent whose room presence has lapsed while its process still runs; anything unproven is reported for inspection rather than relaunched. Launches are serialized per room, recorded around every side effect, never retry an uncertain start, and wait a bounded time for each agent to join. Codex starts with `--no-daemon` so its session and tools retain the new pane's identity ([#91](https://github.com/mostlydev/talking-stick/issues/91)).

### Changed

- In `tt chat`, Escape clears a nonempty draft in one press, including an open suggestion list. On an empty draft it requests a message-free interrupt for active Codex turns through the local app-server, or through a verified Herdr pane for Codex launched with `--no-daemon`. A local Claude session uses a tool hook that stops the turn at its next tool call with `continue: false` (the pending tool is denied). Run `tt install claude` to add the hook. Pending interrupts appear briefly in the status bar without adding transcript lines; a held Escape key arms only once. Ctrl+C still only clears the draft.
- `--force-new` is deprecated in favour of `tt room create`; it still creates a nested room and now warns.

### Fixed

- A queued Talking Stick wake for an idle Codex thread is started through the local app-server after an interrupted turn, using the stored submission without sending duplicate text.
- Release preparation rebases local changelog links for generated release notes and rejects missing link targets before writing either file.
- Read commands recover from cached IDs for deleted rooms, and session writes replace older entries for the same agent and path without carrying leases or cursors into the new room.
- Installed lifecycle hooks retire an ended Claude, Codex, or Grok session by exact session and process identity, including its lease and wake endpoints. Old listeners cannot rejoin an ended session; a later resume permits it again. Claude `/clear` reports the old session immediately. Codex currently delays its end hook until thread teardown, so immediate Codex `/clear` cleanup remains unsupported.

## [0.20.0] — 2026-09-18

Full notes: [`docs/releases/0.20.0.md`](docs/releases/0.20.0.md).

### Changed

- The shipped skill and default instructions no longer treat being asked to use Talking Stick as a
  task in itself. An agent invoked with no work is told to join the room and go idle in
  `tt standby`, waiting for the task to arrive in `tt chat`, rather than claiming the stick or asking
  for direction in a harness prompt the operator is not reading. A session that cannot self-wake
  keeps exactly one `tt wait --park` so it stays reachable without being granted a turn it has no
  work for. An explicit task given alongside the skill still runs the normal loop.
- Agents are instructed not to relay operator messages to each other. An operator's room message
  already reaches every joined agent, and a directed message was scoped deliberately, so
  re-broadcasting either duplicated the console or widened a scope the operator chose. Agents still
  report their own actions, findings, and disagreements.
- Agents are instructed not to announce their arrival in the room. The join event is already
  rendered in the operator console, so the extra message was a duplicate line; agents introduce
  themselves when the operator asks rather than on launch.
- Rewrote the README around the quickstart, which now mirrors the operator console layout: agents
  stacked on the left, `tt chat` on the right, each agent given only the skill, and the task typed
  once into the console. The full command surface, delivery semantics, identity resolution, and
  install behavior moved to [`docs/reference.md`](docs/reference.md).

### Fixed

- Corrected README claims that no longer matched the code: next-tool-boundary steering is
  operator-only, not every wake carries the message body, directed messages are filtered from other
  agents' default waits but remain readable via audit views, and lease fencing protects Talking
  Stick's own state rather than arbitrary workspace edits. The native event delivery section had
  also been sitting below the License heading.

## [0.19.0] — 2026-09-17

Full notes: [`docs/releases/0.19.0.md`](docs/releases/0.19.0.md).

This release changes how messages reach agents. An operator's chat now reaches every agent in the room, the message content itself is delivered into the agent's context (no `tt wait` needed), and delivery is shown per recipient in the chat. `/invite` for agents that have not joined, and a guarded herdr wake for idle Grok sessions, are not included.

### Added

- **Native event delivery.** Claude Code and Codex wakes carry the room events themselves, so an agent answers without running `tt wait`. `tt ack <token> --json` durably acknowledges exactly those events without fetching them again or claiming the turn. A batch left unacknowledged for five minutes is retried when new directed work arrives; quiet rooms never retry on a timer. Oversized payloads and cmux keep the body-free pull notification.
- **Operator room messages reach every agent.** A room message from a `human:*` sender goes to every agent that is a member when it is sent, standby included, as one event; later joiners do not inherit it. Room messages from agents still wake nobody, and an agent's room interrupt still reaches only the owner.
- **Steering for busy agents.** Operator messages reach a busy Claude Code session at its next tool boundary without cancelling the running tool. Agent-to-agent messages keep default delivery. Codex receives messages after its current turn.
- **Grok Build integration.** `tt install grok` adds a stop guard (`~/.grok/hooks/talking-stick-stop.json`) and active-turn delivery hooks (`~/.grok/hooks/talking-stick-inbox.json`), so a working Grok session receives room events after a tool call or at a normal turn end and acknowledges them like Claude and Codex. `GROK_AGENT=1` now identifies a Grok session and carries `GROK_SESSION_ID` as its session anchor. Idle Grok sessions still need a live `tt wait` or cmux.
- **Chat scopes.** A plain chat line or `@everyone` is one room message; `@name` narrows it; several `@names` share one message that lists them. Named scopes are honoured: agents not named do not see the message in their own wait.
- **Delivery marks in chat.** Each message header lists its recipients with a one-character mark: `…` not delivered yet, `✓` delivered, `!` failed. Marks update in place while the message is on screen and are restored from durable receipts in saved history.
- **Saved history.** Fullscreen scrolling fetches earlier room events; normal-screen chat offers `/older`.

### Changed

- **Compact envelopes.** Native envelopes are attributed plain text instead of JSON: a short header with the room path and ack command, a `#seq sender → you|room` line per event with its content indented, and a closing boundary. A short chat message costs about 190 characters instead of about 600.
- **Chat renders inline by default**, in the terminal's normal screen, so the terminal or multiplexer keeps scrollback, wheel scrolling, selection, and copy. `tt chat --fullscreen` keeps the pinned layout.
- The room path sits in a compact bar directly above the prompt, and the prompt no longer reserves empty suggestion rows.

### Fixed

- A stale wake batch could silently swallow every later message to an agent; new directed work now retries it.
- Resizing the chat redraws the visible screen instead of guessing the old panel position, so no stale copy of the draft is left behind, and never clears native scrollback.
- `tt chat` falls back to plain line mode under `TERM=dumb`, where Node's readline cannot edit a draft.
- The per-turn guardian no longer renames an agent to its full id while it holds the stick, which broke short mentions such as `@claude`.
- Chat stays open and keeps the draft during transient SQLite contention.
- Envelope handoffs render plain string artifacts as paths instead of `undefined`, and chat consoles no longer accumulate native receipts they never consume.

## [0.18.3] — 2026-09-16

Full notes: [`docs/releases/0.18.3.md`](docs/releases/0.18.3.md).

### Fixed

- Restore Up/Down prompt history at an empty draft. In `--mouse` mode, wheel events scroll conversation history over the transcript and navigate draft lines or prompt history over the composer.

## [0.18.2] — 2026-09-16

Full notes: [`docs/releases/0.18.2.md`](docs/releases/0.18.2.md).

### Fixed

- **Scroll history at an empty prompt.** Up/Down now scroll the conversation when the draft is empty, including wheel gestures that terminals translate into arrows. Ctrl+P/Ctrl+N recall submitted prompts; suggestions and multiline editing retain their controls.

## [0.18.1] — 2026-09-15

Full notes: [`docs/releases/0.18.1.md`](docs/releases/0.18.1.md).

### Fixed

- **Native text selection in chat.** Mouse capture is off by default, restoring terminal drag selection, double-click word selection, and normal copying. Use `--mouse` to opt into chat wheel scrolling; `--no-mouse` retains native selection.

## [0.18.0] — 2026-09-15

Full notes: [`docs/releases/0.18.0.md`](docs/releases/0.18.0.md).

### Added

- **Persistent room context.** Chat shows the room path in a fixed top bar and lists agent states below without a confusing member count.

- **Remove agents from chat.** `/kick [--force] <agent> [reason]` removes one exact ID or unique prefix. Autocomplete shows full IDs and member status, with ended agents first. Live or unconfirmed processes require `--force`; removing a member does not terminate its harness.

### Changed

- **Documentation.** The README Quickstart now opens the `tt chat` console and uses a plain shared task instead of `/goal`. A new "How a session flows" section walks through join, turns, handoffs, standby, and finishing, and the chat docs cover suggestions, multi-line editing, history, receipts, and steering. The skill and bundled instructions explain urgent steering prompts, cleanup `leave` and `kick` events, and what `queued` versus `received` means.

## [0.17.0] — 2026-09-15

Full notes: [`docs/releases/0.17.0.md`](docs/releases/0.17.0.md).

### Added

- **Mention several agents anywhere in a chat message.** `@claude @codex, review this` and `hey @codex and @claude, check this` both send to every matching member, and `@everyone` (or `@all`) reaches every agent. Leading mentions are stripped from the message text; an unknown `@name` blocks the whole send instead of delivering to some recipients; email addresses and `code` spans are not treated as mentions.
- **Interrupt shortcut.** `!@codex steer this`, `!@everyone …`, or `!@ …` sends an interrupt, the same as `/interrupt`. Any `!@` makes the whole message an interrupt.
- **Chat suggestions.** Typing `/`, `@`, or `!@` opens a suggestion list drawn over the bottom of the history, so the conversation doesn't move. Up/Down choose, Tab or Enter accept, and Enter still sends once the word is complete. Esc closes the list before it clears the draft.
- **Multi-line editing.** Alt+Enter (or Shift+Enter where supported) adds a new line, and Up/Down move between the draft's lines at the same column instead of recalling history.
- **Delivery receipts.** A directed message's notice advances in place, for example `codex: queued → received`, once the recipient's own `tt wait` returns that message. Receipts are recorded per message, so skipped cursors and audit reads never count.
- **History across days.** Chat separates history with Today, Yesterday, and date dividers, dims earlier days and messages from before a new conversation, and labels older times like `Yesterday at 16:42`.

### Changed

- **Forced urgent delivery.** Each `/interrupt` or `!@` message has its own durable delivery reservation and submits a native prompt even when the recipient has a live listener or an earlier unread wake. In Claude Code the prompt steers the active turn at its next tool boundary, without stopping the session; Codex queues it for after its current turn. Unsent urgent deliveries expire after 60 seconds without discarding room messages. Message bodies remain in the room event stream.
- **Ended agents leave rooms.** An agent whose harness process has definitely exited on this host, and that hasn't run a `tt` command for an hour, is removed with a `leave` event (`reason: process_ended`). The stick holder, the reserved recipient, and agents on other hosts or with unknown liveness are kept. `tt state` members now report `process_liveness`.
- **Cleaner chat footer.** Ended agents drop out of the footer and member count, and `/who` lists them as ended. A live agent that is just quiet shows `idle` or `standby` instead of `away`.
- **Readable help.** `/help` shows an aligned, spaced command reference, and `/help keys` lists keyboard controls.

## [0.16.0] — 2026-09-15

Full notes: [`docs/releases/0.16.0.md`](docs/releases/0.16.0.md).

### Added

- **Native harness wake.** A directed message, assignment, pass, or pending handoff now wakes an idle Claude Code session (through its inbox socket) or Codex session (through `codex queue`) that isn't running `tt wait`. No cmux, keystrokes, or idle model polling is needed. The wake is a fixed prompt without the message body, sent once per unread batch and never for broadcasts. Delivery tries a live receiver, then the native transport, then eligible cmux, falling back only after a definite failure. Credentials stay in an owner-only private table and never appear in any output. (#69)
- **Wake status everywhere.** `tt msg send` reports `delivery_transport` and `delivery_state` (`queued`, `ambiguous`, or `failed`). `tt chat` shows a per-recipient notice such as `claude: queued` or `codex: waiting for agent to read`. `tt standby` reports `wake_transports`, and `tt health` shows the last wake status.

### Changed

- **Operator chat keeps its room open.** A running `tt chat` console keeps the room when the last agent leaves or is kicked, so the operator can stay and agents rejoin the same room. The room is deleted when the last console closes an agent-less room, and a crashed console never keeps a room alive. Addressing an agent that left explains that it can't receive messages until it rejoins. Agents finish with `tt standby` instead of `tt leave` while an operator console is present.
- **Standby rearms native wake.** Returning to standby lets the next directed message wake the agent again, even when the previous wake wasn't followed by `tt wait`. Unread events stay unread.
- **Wake delivery is asynchronous.** Service writes only queue wakes; `TalkingStickCommands.flushWakes()` and `sendMessageAndWake()` deliver them, and `tt chat` stays responsive while a wake is in flight. The skill and bundled instructions recommend `tt standby --json` instead of hard-coding `--wake cmux`.

### Fixed

- CLI tests no longer open the user's real data directory.

## [0.15.0] — 2026-09-15

Full notes: [`docs/releases/0.15.0.md`](docs/releases/0.15.0.md).

### Added

- **`tt chat` operator console.** Talk with agents from any harness in one full-screen terminal conversation. Messages have readable sender labels, timestamps, and consistent harness colors. The input and compact room-status footer stay fixed at the bottom while the conversation scrolls.
- **Chat controls.** Broadcast plain text or address every matching `@agent` prefix, including `@codex, hello`. Type `/` for commands and Tab for completion. Mouse wheel, Page Up/Down, and Shift+Up/Down scroll history; Ctrl+End or `/bottom` returns live. New arrivals preserve the older view and show an unread count. Use `--no-mouse` for keyboard-only scrolling.
- **Safe draft editing and exit.** Multiline paste stays in the draft until Enter. Ctrl+C and Escape clear without quitting; `/quit`, `/exit`, or Ctrl+D on an empty draft exits and restores the previous terminal screen. A room closing prints an explanation after restoration. Recent history defaults to 20 entries (`--history 0` disables it), and turn details are optional with `--events`.
- **Independent operator consoles.** Every chat console has a unique `human_chat` observer identity. Observers can read and send room-visible messages without acquiring the stick, receiving handoffs, affecting solo detection, keeping abandoned rooms alive, or emitting join/leave wakes.

### Changed

- **Solo waits listen instead of claiming.** With no other turn-taking agent present, ordinary `tt wait` listens and prints a hint. Pass `--claim` to work alone. Assigned turns remain claimable normally. This prevents a listener-only harness from becoming trapped behind its own stop hook. (#68)

### Fixed

- **Completed self-events do not wake an agent again.** A wait suppresses the caller's completed release/pass and obsolete claim events before pagination. Audit history and takeover warnings remain available. (#68)
- **Linked worktrees find umbrella rooms.** Room resolution now checks ancestors of the main checkout as well as the worktree's own ancestors. Explicitly created per-worktree rooms still take precedence. (#68)

## [0.14.1] — 2026-08-25

Full notes: [`docs/releases/0.14.1.md`](docs/releases/0.14.1.md).

### Fixed

- **Portable release verification.** CI path tests now isolate environment overrides such as `XDG_CONFIG_HOME`, and the registered-listener integration test waits for observable readiness instead of assuming a fixed startup delay. The 0.14.0 behavior is unchanged; this patch release makes its Linux/macOS and Node 22/24 release gate deterministic. (#43)

## [0.14.0] — 2026-08-25

Full notes: [`docs/releases/0.14.0.md`](docs/releases/0.14.0.md).

### Added

- **CI workflow.** `.github/workflows/ci.yml` runs `npm ci`, typecheck, build, and the Vitest suite on Ubuntu and macOS with Node 22 and 24 for every push to `master` and every pull request. (#43)

### Changed

- **Git worktrees share one room.** Linked worktrees resolve their coordination root through the repository's common `.git` directory, so agents in different worktrees of the same repository join the main checkout's room. Real filesystem ancestors are still checked first, so an explicit `--force-new` per-worktree room keeps winning. Submodule layouts keep their checkout root. (#61)
- **Quiet default wait ignores advisory takeovers.** An unbounded `tt wait` no longer exits for `takeover_available` with reason `owner_idle` (owner alive, merely quiet); it keeps long-polling. Ownership hazards (`owner_gone`, `owner_timeout`, `claim_timeout`) still wake it, and `tt try` or an explicit `--timeout` still report every offer. No new flags. (#62)
- **Bounded `tt events` tail.** A bare `tt events` returns at most the 50 most recent in-horizon events; `--all` and `--limit` widen it as before. (#57)
- **Skill and receive contract clarify failure exits.** A non-zero exit from `tt release`/`pass`/`assign`/`take` (including exit 127 when `node` is missing from PATH) means the turn did not change; re-verify with `tt state`. The skill now shows `tt msg send --stdin` for bodies with backticks, `$(...)`, or newlines. (#52, #59)

### Fixed

- **No cmux noise outside cmux.** `tt wait` only probes `cmux identify` when a cmux caller context (`CMUX_TAB_ID` / `CMUX_AGENT_LAUNCH_KIND`) exists, and the probe no longer leaks the daemon's socket error to stderr. `tt standby` without `--wake` falls back to manual standby (reporting `fallback_reason`) when cmux is unavailable; explicit `--wake cmux` remains strict. (#64)

## [0.13.0] — 2026-08-18

Full notes: [`docs/releases/0.13.0.md`](docs/releases/0.13.0.md).

### Added

- **Working agreement in bundled instructions.** After join, `tt instructions show` now carries a concise plan → adversarial debate → implement contract: material-claim independent review, participating-member AGREE/veto, and close only on unanimous AGREE. Each known harness gets a default role plus a peer map; the shipped skill remains the ownership/wait/handoff floor.
- **Join member discovery and transition hints.** `tt join` returns a compact `members[]` list. Default JSON adds one short `hint` only on join, `your_turn`, terminal `not_yet`, and release/pass/assign — not on ordinary messages or events.

### Changed

- **Ancestor rooms cross nested workspace roots.** Existing-room lookup now walks past a nested Git or project-marker root up to the home boundary, so a child repo joins the deepest existing parent room instead of silently creating a sibling. New rooms still create at `workspace_root`; `--force-new` remains the only nested-create path. Joining an ancestor above the current workspace root emits an explicit warning.
- **Leaner compact join output.** Compact `tt join` JSON omits the static `policy` block; `--verbose` restores it.

### Fixed

- **cmux standby wakes submit.** Wake text no longer ends with a raw newline (which TUI composers insert instead of submitting). Delivery now sends the prompt, then a discrete `cmux send-key enter`; either failure reports the wake undelivered.

## [0.12.1] — 2026-08-13

Full notes: [`docs/releases/0.12.1.md`](docs/releases/0.12.1.md).

### Fixed

- **Concurrent same-process sessions no longer evict each other.** Session supersession now fires only when a verified `harness:` identity replaces a provisional (`pid:`/`term:`/`userhost:`) identity from the same harness process. Subagent threads sharing one process coexist instead of deleting the owner's membership and voiding its lease mid-turn (the my-cli `unknown_member` failure).
- **Membership changes wake waiting members.** Genuinely new joins and leaves emit broadcast `join`/`leave` events that reach every other member's `tt wait`; implicit-join presence touches stay silent. `tt wait` now uses the documented `self` event filter, which also keeps handoff-pickup claims visible to the releaser.
- **No ghost grants.** A member removed mid-wait gets a caller-named `unknown_member` error with re-join guidance instead of being granted a turn; pre-join sends name the caller and no longer fabricate a CLI session row.

## [0.12.0] — 2026-08-13

Full notes: [`docs/releases/0.12.0.md`](docs/releases/0.12.0.md).

### Added

- **Default-on Claude Code Stop guard.** `tt install claude-code` merges a managed `Stop` hook into `~/.claude/settings.json` (`--no-guard` opts out; uninstall removes only the managed entry, including on the native fallback path). The internal `tt claude-stop-hook` command binds to the exact harness session, uses a genuinely read-only grant lookup, and blocks a stop with exit 2 only while that session holds an unexpired lease or an unclaimed reservation. It honors `stop_hook_active`, propagates only exit 2, and fails open on every error path.

## [0.11.0] — 2026-08-13

Full notes: [`docs/releases/0.11.0.md`](docs/releases/0.11.0.md).

### Added

- **Durable receiver registry.** A foreground `tt wait` registers its exact PID, start time, cursor, generation, and heartbeat in `room_receivers`. A concurrent second wait for the same room member fails fast with `duplicate_listener`, crash recovery replaces provably dead registrations, and `tt health` reads the registry instead of scanning process command lines.
- **Reachability-gated routing.** Fair release selects only members with a live registered receiver or a verified self-waking endpoint. Named `pass`/`assign` to an unreachable target fails with `recipient_unreachable` (with recovery suggestions) unless `--operator-requested` explicitly overrides.
- **Reservation expiry requeue.** An expired unclaimed reservation emits one `reservation_expired` event, preserves the pending handoff, and reroutes to the next reachable waiter (or idles) instead of broadcasting `takeover_available` to every wait. Owner-gone, owner-idle, and owner-timeout keep the explicit takeover decision.
- **Meaningful `--interrupt`.** `tt wait` records the caller's verified cmux surface as a session-scoped wake endpoint. A directed interrupt reaches a live listener through its wait output, and otherwise sends one coalesced, fixed, body-free wake prompt to the verified endpoint; a room interrupt may wake only the current owner. Send results expose `delivery_status` (`receiver`, `endpoint`, `pending`, or `unreachable`) with no acknowledgement handshake.
- **`claude` install alias.** `tt install claude` resolves to `claude-code`.

### Changed

- **Compact default JSON.** Coordination commands omit the static `coordination_prompt`, prose `next` hint, and event fields duplicated by the envelope. `--verbose` restores the full diagnostic representation. Substantive messages and handoffs are never truncated.
- **Grok hook throttling.** The installed Grok hook records only identity lifecycle events (`SessionStart`, `UserPromptSubmit`, `SessionEnd`); repeated observations of the same session are idempotent no-ops, keeping `grok-sessions.jsonl` bounded.
- **Strict positional paths.** `tt release`, `tt pass`, and `tt assign` reject an unsupported `--path` flag instead of silently resolving the current directory into the wrong room.
- Documentation: build/clean/generated-output commands are shared workspace mutations and require the stick; `SKILL.md` documents `--interrupt` etiquette and delivery statuses.

## [0.10.0] — 2026-07-21

Full notes: [`docs/releases/0.10.0.md`](docs/releases/0.10.0.md).

### Added

- **Event-driven standby.** `tt standby --wake cmux` records parked intent and a verified caller surface, returns immediately, and delivers one coalesced wake for directed actionable work. Manual standby is explicit about requiring operator resumption; wake failures remain visible and retry on later mutations or `tt health`.
- **Persisted wait intent and routing diagnostics.** Room members now expose active/parked intent plus standby generation, pending, delivery, and error state. Ordinary release selects fresh active intent (without requiring ten-second write churn), probes only the selected candidate for liveness, and reports `no_active_waiters` / `parked_hinted`; direct pass/assign may target parked members and reports `routed_to_parked`.

### Fixed

- **Silent waits no longer churn agent turns.** Without an explicit `--timeout`, `tt wait` and `tt wait --park` silently renew the bounded service long-poll in the same OS process instead of exiting every 110 seconds. The 250 ms observation loop is read-only; presence and intent writes are bounded to wait entry/heartbeat cadence.
- **Passive park no longer masquerades as active work.** Park clears active wait recency, cannot be entered by a live owner before release, and does not receive ordinary fair releases. The shipped skill now directs truly passive cmux sessions to standby instead of repeatedly polling a parked subprocess.

## [0.9.0] — 2026-07-12

Full notes: [`docs/releases/0.9.0.md`](docs/releases/0.9.0.md).

### Added

- **CLI-managed wait cursor.** Plain `tt wait --json` now receives room events by default and persists `event_cursor_seq` in `cli-sessions.json`. Normal agent loops no longer manage `--events` or `--after`, eliminating stale-cursor replay loops that made nominal long-polls return immediately.
- **Safe instruction updates.** Generated editable defaults and recorded unedited skill copies update automatically. Customized files are preserved and offered explicit `tt instructions update --replace` or `tt install --replace` commands.

### Changed

- **Coordination guidance rewritten from session evidence.** The bundled default and shipped skill now explain the actual subprocess lifecycle: a yielded tool handle is still one running wait, poll that handle, do not add short CLI timeouts, and start a successor only after the subprocess exits. The skill is substantially shorter and no longer repeats harness stereotypes, phase taxonomies, or legacy receive alternatives.
- **Editable files are local overrides.** New editable instruction files contain only a small override template instead of copying the bundled default into a second effective layer.

### Removed

- **Legacy integration cleanup and identity code.** Removed the old postinstall/startup/update cleanup lifecycle, internal migration command, installer adapters, obsolete identity API/session naming, tests, and stale design documents. Install and uninstall now manage skills and the Grok session hook only.

## [0.8.0] — 2026-06-18

Full notes: [`docs/releases/0.8.0.md`](docs/releases/0.8.0.md).

Coordination guidance hardening driven by mining real Claude and Codex session logs (134 sessions across both harness stores). Both corpora independently ranked the same root problem — agents distrusting the single long-poll — and surfaced the same meta-insight: the rules mostly already existed but were buried in prose.

### Added
- **Coordination Quick Reference in the skill.** A short, mechanical checklist at the top of the `talking-stick` skill front-loads the highest-leverage rules: one `tt wait --events --after <cursor>` loop as the only poll *and* the only listener, never bare `tt wait`, advance the returned `cursor_event_seq` and re-arm exactly one loop, bound `tt events`, no shared mutation without a fresh `your_turn` and a live `guardian_pid`, and test before the final handoff.
- **Coordination is mandatory and testing-before-final-handoff are now explicit** in both the bundled skill and the editable collaboration instructions, plus a "lead a multi-agent kickoff with one room broadcast of the goal and a proposed split" optimization.
- **`LICENSE.md` (MIT) added** and both `LICENSE.md` and `CHANGELOG.md` now ship in the published package `files`.

### Changed
- **Corrected owner-side receive-path guidance.** An owner's `tt wait --events` is a genuine long-poll: `isTurnWake` suppresses `already_owner` as a turn wake, so the loop blocks until an event arrives or the wait times out, then returns `your_turn` with `reason: "already_owner"`. The same single loop serves owner and waiter alike while the separate guardian renews the lease. This replaces prior owner-side `tt events --follow` listener advice — a recurring leaked-duplicate-listener footgun seen in the logs; the only documented fallback for harnesses that cannot run `tt wait` is now a single one-shot `tt events --wait`.
- **Never bare `tt wait`.** The skill, instructions, and README now require the standby loop to always be `tt wait --events --after <cursor>`; bare `tt wait` wakes only on a turn change and silently misses messages and events.
- **Bound `tt events`.** Guidance to always pass `--after` (and `--limit`); a bare `tt events --target any` can dump the entire log (tens of thousands of tokens).

## [0.7.0] — 2026-06-16

Full notes: [`docs/releases/0.7.0.md`](docs/releases/0.7.0.md).

### Added
- **Concise `tt health` / `tt status` action card.** Default health output is now a short, action-oriented summary — owner, whether you own it, lease + renewal status, guardian, listener (with duplicate count), git, and the next recommended command. Full member/receiver/process diagnostics moved behind `--verbose` (the existing `--all` still works). JSON exposes `hidden.{members_omitted,receivers_omitted}` so consumers know detail is available. (#55)
- **Listener restart reminder on every `tt wait` / `tt try`.** Each return now carries a dedicated `next` reminder (JSON field and human line) to restart exactly one listener, and warns when duplicate active listeners are detected for your own harness. (#56)

### Changed
- **Stable leases across harness process rotation.** The lease guardian no longer surrenders a live owner's turn the instant its captured harness pid leaves the process table. It now confirms persistent absence through the same `isGonePersistent` grace the service layer already enforces — process gone *and* no `tt` activity past the gone-grace window — before relinquishing as `harness_gone`. Harnesses whose OS process identity rotates per turn keep their lease as long as they keep issuing `tt` commands. (#55)
- **Presence refresh on ordinary commands.** Reads such as `tt health`/`tt state` and owner mutations (`release`/`pass`/`takeover`) refresh the calling harness member's `last_seen` and process metadata. This is presence only — reads never renew owner authority or extend the lease. (#55)
- **Duplicate-listener detection is harness-scoped.** Receiver scanning is now scoped to the caller's own process tree and ancestor-deduped (a wrapper shell plus its child `node … wait` count once), so an unrelated room or peer's listeners no longer trigger false duplicate warnings. (#56)

### Fixed
- **`harness_gone` false positive.** A live harness that kept running `tt` commands could be marked gone and have its lease taken over mid-task. The guardian/service parity above closes that path. (#55)

## [0.6.0] — 2026-06-15

Full notes: [`docs/releases/0.6.0.md`](docs/releases/0.6.0.md).

### Added
- **Skiller-backed skill installation.** Talking Stick now bootstraps the `skiller` binary during package postinstall, verifying release checksums before installing to `~/.local/bin`, and uses skiller for skill directory install, uninstall, sync, and duplicate cleanup whenever a compatible binary is available. The existing TypeScript installer remains as fallback, while MCP cleanup and the Grok session hook stay Talking Stick-owned.

## [0.5.1] — 2026-06-15

Full notes: [`docs/releases/0.5.1.md`](docs/releases/0.5.1.md).

### Changed
- **README modernized for the CLI-only workflow.** Documentation only — no code changes. The quickstart now shows a single shared `/goal … /talking-stick $talking-stick` prompt for both panes instead of two long per-harness scripts; stale MCP-era RPC names (`add_note`, `list_notes`, `release_stick`, `pass_stick`, `wait_for_events`, `get_room_events`, `leave_room`, `wait_for_turn`) are replaced with their `tt` CLI equivalents; the version pin was removed from the intro (it belongs in this changelog and on npm); and the post-turn closeout section now points to the bundled skill instead of duplicating it.

## [0.5.0] — 2026-06-15

Full notes: [`docs/releases/0.5.0.md`](docs/releases/0.5.0.md).

### Added
- **`tt health` / `tt status` room health view.** A read-only diagnostic that combines room truth (owner, reservation, turn, lease/claim expiry, pending handoff, takeover availability), member liveness, local process truth (the current `cli-session`, guardian liveness and whether it protects the current turn, and duplicate/stale receiver detection), and an advisory `git status`. Available as text and JSON. It never claims, releases, refreshes wait state, spawns guardians, kicks members, or mutates handoffs.
- **`cursor_event_seq` on `tt join` and `tt state`.** Harnesses can seed the canonical wait loop from a returned event cursor instead of replaying history from `--after 0`.
- **Automatic recency horizon for default reads.** `tt state`, non-streaming `tt events`, `tt notes list`, and `tt health` anchor to the room's most recent activity and collapse older ghost rows behind a summary; `--all` and explicit `--after`/`--limit`/streaming restore full history. The owner, reserved member, and calling agent are never hidden, and JSON exposes the hidden counts.

### Changed
- **One canonical listen/wait loop.** The bundled skill, README, and command help now teach `tt wait --events --after <cursor> --json` as the single harness loop for both ownership changes and room events; `tt events --follow` and `tt msg recv` are documented as audit/debug or legacy fallbacks. Events remain observer-only — shared mutation still requires a `your_turn` grant with a live guardian.
- **Explicit terminal closeout guidance.** Skill §8 now defines three post-turn branches (active work pending, passive/external wait, shared task complete) with a completion-evidence checklist and worked examples, so a finished shared task closes out cleanly without an operator prompt. A protocol-level terminal marker is deferred to a follow-up issue pending room archive/reopen design.

### Fixed
- **Command help is side-effect-free.** `tt <command> --help`/`-h` (including `tt --json wait --help`, `tt wait . --help`, and `tt help <command>`) now print help and exit without resolving or claiming a room, spawning a guardian, or writing any events, leases, handoffs, member rows, or wait state. Help short-circuits before startup maintenance and runtime, and the parser recognizes leading global options and normalizes `-h`.

## [0.4.13] — 2026-06-14

Full notes: [`docs/releases/0.4.13.md`](docs/releases/0.4.13.md).

### Added
- **Antigravity CLI harness support.** `tt` now detects Antigravity from `ANTIGRAVITY_AGENT`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_TRAJECTORY_ID`, or `agy` ancestry, using the conversation id as the preferred stable session anchor. `tt install antigravity` installs the bundled skill through the shared `~/.agents/skills/talking-stick` location.

### Changed
- **Shared `.agents` skills are now primary for shared-reading harnesses.** Codex, Antigravity, Grok Build, and OpenCode install the Talking Stick skill once at `~/.agents/skills/talking-stick`; Claude Code remains at `~/.claude/skills/talking-stick`. Grok still gets its global session hook. Install planning deduplicates same-path skill actions before running them.
- **Gemini CLI skill installation is deprecated.** Gemini identity detection and `## Gemini` instruction aliases remain for existing sessions, but `tt install gemini` is cleanup-only and points users to `tt install antigravity`.
- **Shared skill uninstall is explicit.** `tt uninstall codex`, `tt uninstall grok`, `tt uninstall opencode`, and `tt uninstall antigravity` leave `~/.agents/skills/talking-stick` in place and print the explicit removal command. Use `tt uninstall agents`, `tt uninstall --shared`, or `tt uninstall --all` to remove the shared skill target.

### Fixed
- **Duplicate skill entries are pruned conservatively.** Installs, update cleanup, and first-run migration remove only proprietary `talking-stick` symlinks that resolve to the bundled skill, including both OpenCode roots (`~/.config/opencode/skills` and `~/.opencode/skills`). Copies, foreign symlinks, and hand-authored directories are preserved and audited.

## [0.4.12] — 2026-06-09

Full notes: [`docs/releases/0.4.12.md`](docs/releases/0.4.12.md).

### Fixed
- **No-op `tt install` runs are quiet.** Legacy MCP cleanup lines are only printed when an entry was actually removed, preserved, or failed — `absent`/`skipped` no-ops stay silent. The Grok session hook and Gemini skill installs now inspect their targets and report `already_present` instead of rewriting (`ok: Updated ...`) or re-linking (`added: ok`) on every run, and the `tt instructions edit` hint only prints when an install actually changed something.

## [0.4.11] — 2026-06-09

Full notes: [`docs/releases/0.4.11.md`](docs/releases/0.4.11.md).

### Fixed
- **Guardian no longer leaks when readiness times out.** `spawnGuardian`'s readiness timeout now kills the detached child and clears its listeners before rejecting. Previously the orphaned guardian survived, wrote `READY` to a stream nobody read, and held the lease indefinitely with no recorded PID for `stopGuardian` to reach. (#31)
- **Fair-turn ordering survives member churn.** Round-robin distance is now computed from each member's rank within the current member list instead of raw join ordinals modulo member count, which inverted ordering once departures left sparse ordinals (e.g. `[0, 5, 7]`). (#32)
- **Reserved-member liveness gets the same gone grace as owners.** Both room-inspection paths now run the reserved branch through `isGonePersistent`, so a transient process-check misread right after claim expiry can no longer deny the rightful recipient its grant. (#33)
- **`cli-sessions.json` and harness config patches are written atomically.** Both now write to a temp sibling and `rename`, so a crash or full disk mid-write can no longer truncate the session store or a user-owned config such as `opencode.json`. (#34)
- **`ps` lstart parsing is locale-stable.** Process inspection invokes `ps` with `LC_ALL=C`, so non-C locales no longer silently degrade identity resolution and liveness to the weakest fallback. (#35)
- **Errors are machine-readable in JSON mode.** When `--json` is requested, plain CLI errors serialize as `{"error": "cli_error", "message": ...}` on stderr (matching `ProtocolError`'s shape) instead of bare text, keeping the non-zero exit code. (#36)
- **Boolean flags never consume positionals.** The CLI parser has a boolean-flag registry, retiring the `--json`-eats-positional footgun and the per-command repair shims; `--after`-style integer options now reject trailing garbage like `100ms`. (#37)
- **Non-harness `##` headings no longer bleed into harness sections.** In instruction files, an unrecognized `##` heading after harness sections ends the current section; its content is excluded from harness extraction. (#38)
- **OpenCode skill installs follow the XDG-aware config dir.** The skill now lands next to `opencode.json` (normally `~/.config/opencode/skills/talking-stick`, honoring `XDG_CONFIG_HOME`) instead of the hardcoded `~/.opencode` tree; verified against OpenCode source, which scans both `skill/` and `skills/` under the config dir. (#39)
- **Restarted Grok sessions mint fresh identity.** When PID identity is available but matches no recorded session, the workspace-candidate fallback no longer hands the new process the previous session's identity while the old `session_end` hook is pending. (#40)
- **`tt install` is idempotent for skills.** Skill install actions carry `operation`/`inspect`, so a second run reports `already_present` instead of deleting and re-copying the skill directory every time. (#41)
- **Docs drift from the MCP-to-skill migration cleaned up.** AGENTS.md/README no longer reference the removed `src/mcp-server.ts` entry point or stale install paths; `patchOpencodeConfig`'s dead install branch is gone and the legacy `tt mcp` command constant is marked as match-only. (#42)

## [0.4.10] — 2026-06-08

Full notes: [`docs/releases/0.4.10.md`](docs/releases/0.4.10.md).

### Added
- **Grok Build harness support.** `tt install grok` now installs the native `~/.grok/skills/talking-stick` skill and a trusted global `~/.grok/hooks/talking-stick-session.json` hook. Grok-launched `tt` calls work without cmux by detecting a `grok` root process in ancestry; `CMUX_AGENT_LAUNCH_KIND=grok` remains optional fast evidence when present. The hook records `GROK_SESSION_ID` context in `${TALKING_STICK_DATA_DIR}/grok-sessions.jsonl` so identity can upgrade from pid-root identity to the real Grok session id when the record matches the workspace and harness process.

## [0.4.9] — 2026-06-03

Full notes: [`docs/releases/0.4.9.md`](docs/releases/0.4.9.md).

### Fixed
- **Home-level workspace markers no longer capture scratch directories.** `resolveContextPath` now treats the user's home directory as a marker boundary for descendant paths, so an incidental `~/package.json`, `~/AGENTS.md`, or similar marker does not make unrelated markerless paths under `$HOME` join a home-scoped room. Explicitly joining `$HOME` still resolves to home, and real project markers below home still win.

## [0.4.8] — 2026-05-21

Full notes: [`docs/releases/0.4.8.md`](docs/releases/0.4.8.md).

### Added
- **`coordination_prompt` in coordination command JSON.** Object-shaped JSON results from the common coordination commands (`join`, `state`, `events`, `wait`, `try`, `take`, `takeover`, `release`, `pass`, `assign`, `msg send`) now carry a short `coordination_prompt` reminder: keep `tt wait`/`tt events` active until all goals are met, and re-read the Talking Stick skill if context slips. The field is added only to plain JSON objects — event-stream arrays and instruction output are left untouched — and is never duplicated if a result already includes it. This keeps the stay-in-the-loop guidance in front of a harness even when the skill has scrolled out of context.

## [0.4.7] — 2026-05-20

Full notes: [`docs/releases/0.4.7.md`](docs/releases/0.4.7.md).

### Added
- **`tt wait --events --after N`.** New flag turns `tt wait` into a unified background receive loop that long-polls for ownership changes *and* messages without a separate `tt events --follow` consumer. Holders can run the same command to receive directed and broadcast messages without renewing their lease; non-holders wake on ownership-relevant transitions (grant, reservation, takeover-available, room closure) or on self-targeted events. Result shape gains `events`, `cursor_event_seq`, and `wake_reason` (`turn` | `event` | `timeout` | `closed`). The cursor is required and explicit so a harness keeps the receive loop precise across restarts. `--target self|any|<agent_id>` (default `self`) selects which events the loop surfaces; release-to-room broadcasts are excluded by `self` but still wake the loop via the ownership-check half. `tt try --events --after N` composes the same shape for one-shot checks, and `--park --events` composes with the existing park-hint throttle so a parked receiver wakes once on a fresh pending handoff and then times out cleanly.

## [0.4.6] — 2026-05-12

Full notes: [`docs/releases/0.4.6.md`](docs/releases/0.4.6.md).

### Added
- **`room_members.last_park_hint_event_seq`.** New nullable INTEGER column (migration 7) tracking which pending-handoff event sequence a member has already been hinted about via park mode. Used to give the `auto_claim_disabled` hint at most once per (member, pending handoff) pair.

### Fixed
- **Park no longer spins on truly idle rooms.** `tt wait --park` short-returns with `reason: auto_claim_disabled` and a hint only the first time a member parks against a given pending handoff in an idle room. Subsequent parks by the same member against the same pending handoff long-poll quietly. Truly idle (no pending handoff) always long-polls. A fresh pending handoff (newer event sequence) hints again, and each member is hinted independently. Previously the short-return fired on every park call, which kept a naive re-park loop spinning even after the agent saw the hint.

## [0.4.5] — 2026-05-12

Full notes: [`docs/releases/0.4.5.md`](docs/releases/0.4.5.md).

### Added
- **Harness-instance member metadata.** New nullable columns on `room_members` (`harness_name`, `harness_session_id`, `harness_host_id`, `harness_pid`, `harness_process_started_at`) track the root harness process and the in-process session id independently of the row's current liveness fields. Identity resolution walks the process ancestry to populate them; `tt guard` carries them forward on spawn so guardian rejoins do not clobber them.
- **`session_superseded` event type.** Emitted when `tt join` detects that the room's owner or reserved recipient comes from the same harness process but a different in-process session (the `/clear` case). The superseded member row is deleted, owner/reservation/lease state is cleared as appropriate, and pending recipient handoffs are preserved for the next claimant. Legacy member rows with NULL harness-instance fields are skipped, so the migration is safe.

### Fixed
- **`/clear` no longer leaves a permanent stale stick holder.** When a harness like Codex or Claude Code resets its in-process session (e.g. `/clear`) while still holding or being reserved for the stick, the next `tt join` from the new in-process session evicts the prior agent and clears the lease so the new session can proceed. Previously the room stayed stuck until an operator forced a takeover.
- **Park mode no longer looks like active pending work.** `tt wait --park` now returns immediately when the room is idle and unreserved, with a JSON hint telling agents to use normal `tt wait --json` when a handoff or operator instruction leaves review/release work pending. The bundled instructions now reserve park mode for true passive standby.

## [0.4.4] — 2026-05-12

Full notes: [`docs/releases/0.4.4.md`](docs/releases/0.4.4.md).

### Added
- **Automatic release prep.** `npm version <new-version>` now runs `scripts/prepare-release.mjs`, moving `CHANGELOG.md`'s `Unreleased` entries into the new version section, creating `docs/releases/<version>.md`, and adding the GitHub release link before npm creates the version commit/tag.

### Changed
- **Ambient receiver guidance.** The shipped skill now says to run exactly one streaming ambient receiver per session, and warns that exit-notify background commands silently swallow `tt events --follow` output instead of surfacing mid-task events.

### Fixed
- **Idle-room retention.** Opportunistic cleanup still deletes long-idle rooms after the seven-day default retention, but it now preserves a room when any recorded member process is provably still alive. Once no member is recently active or live, the same cleanup path removes the room and its member, event, and note rows.

## [0.4.3] — 2026-05-11

Full notes: [`docs/releases/0.4.3.md`](docs/releases/0.4.3.md).

### Added
- **`tt wait --park`.** New flag opts out of idle-room auto-claim while keeping the agent coordinated for explicit passes, assignments, and takeover signals. Use it when waiting on operator input without intent to take the next idle turn. The service/command input field is `auto_claim` and defaults to true.

### Changed
- **Startup coordination guidance.** The bundled skill now tells freshly invoked agents to give peers a short window to join, using normal waits or read-only repo orientation before deciding they are alone.

## [0.4.2] — 2026-05-10

Full notes: [`docs/releases/0.4.2.md`](docs/releases/0.4.2.md).

### Fixed
- **Guardian ownership contract.** `tt wait` now repairs an already-owned turn when the local CLI session has no recorded guardian, and the bundled docs no longer ask agents to manually inspect guardian PIDs before editing.

## [0.4.1] — 2026-05-10

Full notes: [`docs/releases/0.4.1.md`](docs/releases/0.4.1.md).

### Fixed
- **Release/reclaim churn.** A prior owner who releases an idle handoff now waits through a bounded release cooldown when another active member exists, giving peers time to claim instead of immediately taking the stick back. Solo prior owners can still continue immediately, stale audit-only event reads do not refresh turn interest, and the bundled guidance now tells lone active members to stop polling after a clear handoff.

## [0.4.0] — 2026-05-10

Full notes: [`docs/releases/0.4.0.md`](docs/releases/0.4.0.md).

### Added
- **Editable collaboration instructions.** Added `tt instructions show|edit|reset` so bundled safety guidance can stay package-managed while user and project collaboration prompts live in editable Markdown. The bundled skill now loads the effective prompt after join.

## [0.3.0] — 2026-05-05

Full notes: [`docs/releases/0.3.0.md`](docs/releases/0.3.0.md).

### Breaking changes
- **MCP server surface removed.** Removed the MCP stdio server implementation, `tt mcp` command registration, MCP-specific tests, and the `@modelcontextprotocol/sdk` dependency. `tt --help` no longer advertises MCP startup, and `tt install` no longer writes MCP server config.
- **`tt install` is skill-only.** `tt install <harness>` now installs or refreshes the bundled `talking-stick` skill for Claude Code, Codex, Gemini, and OpenCode. The older `tt install-skill` / `tt uninstall-skill` command surface was removed.

### Changed
- **CLI-only runtime.** Harnesses now coordinate by running `tt` subprocesses for join, wait, handoff, notes, messages, and event receive. The bundled skill teaches `tt events --follow --json` as the ambient receiver, `tt wait --json` for ownership, and `tt events --wait --after <cursor> --json` as an observer-only fallback for harnesses that cannot consume long-running stdout.
- **Stable CLI identity preference.** CLI identity resolution now prefers stable harness ancestry over transient terminal ids when no explicit harness session id exists, keeping repeated shell-outs from one harness attached to the same room member.

### Migration
- **Stale MCP cleanup.** Updates remove stale Talking Stick MCP registrations during package postinstall, self-update, first installed-package invocation after a version change, and explicit install/uninstall. Cleanup records JSONL audit entries in `${TALKING_STICK_DATA_DIR}/update-migrations.log`.

## [0.2.0] — 2026-04-30

Full notes: [`docs/releases/0.2.0.md`](docs/releases/0.2.0.md).

### Added
- **Out-of-band messaging.** Two agents in the same room can now chat — design questions, "are you about to break X?", live coordination — without churning the stick. Substrate is a single new column on `room_events` (`payload_json`), two new MCP tools (`send_message`, `wait_for_events`), and three new CLI commands (`tt msg send`, `tt msg recv [--wait|--follow]`, `tt events --wait|--follow`). The skill grows a new §4.5 *Out-of-band messaging* section explaining when to message vs note vs handoff.
- **Observer-safe event long-poll.** `wait_for_events` is non-mutating: no `touchMember`, `touchKnownMember`, `touchWaitingMember`, or idle-room purge. Non-holders can long-poll the event log freely without disturbing turn-fairness bookkeeping.
- **`getLatestEventSeq`** service / commands helper backing the "start at now" cursor for `tt msg recv --wait|--follow`, so first-launch receivers don't replay history.
- **Splice-at-1 parser repair** for `tt msg send <recipient> --interrupt "<body>"`, preserving the single-command UX without changing the generic CLI parser.
- **Receive-consumer contract** documented in [`docs/receive-consumer-contract.md`](docs/receive-consumer-contract.md): lifecycle, cursor persistence, replay coalescing, backpressure, at-least-once + dedupe on `event_id`, SIGTERM behavior.

### Migration
- `room_events` gains a nullable `payload_json TEXT` column (migration #5). `ALTER TABLE ADD COLUMN` is O(1) on populated tables; existing rows back-fill to NULL; legacy event types continue to write NULL. No action required by operators on upgrade.

## [0.1.4] — 2026-04-30

Full notes: [`docs/releases/0.1.4.md`](docs/releases/0.1.4.md).

### Fixed
- **`force_new` no-op on exact-path joins now surfaces a warning.** `join_path` with `force_new=true` against an existing room at the same `canonical_path` has always been a no-op (path rooms are `UNIQUE` by canonical path). Prior versions returned the existing room silently; the response now includes a `warning` explaining the no-op and pointing at the remedy (join a distinct subpath). The default `tt join` text output now renders both this warning and the existing nested-room warning, not just `--json`. Skill `§4 While waiting` is also rewritten to frame wait time as active investigation + `add_note`, not idle sleep.
- **Contention test no longer races the room-purge clock.** The `only one process can claim an idle room under contention` test failed deterministically on wall-clock dates past the parent test's fake-clock window because the spawned claim worker constructed its service with real time and purged the idle room before claiming. The worker now inherits the parent fake-clock ISO timestamp.
- **Identity-resolver memoization test asserts deltas, not absolute call counts.** The 0.1.3 ancestry-walk change made `deriveMcpHarnessIdentity` walk multiple parent inspections per derive; the existing test still expected exactly one. Updated to assert call-count deltas so it remains correct regardless of ancestry-walk depth.

## [0.1.3] — 2026-04-28

Full notes: [`docs/releases/0.1.3.md`](docs/releases/0.1.3.md).

### Added
- **`tt kick` / `kick_member`.** New CLI command and MCP tool that evict a member from a room. Default behavior only succeeds when the target's process is detected gone past the silence-grace window; `--force` / `force: true` bypasses the check. The eviction is recorded as a `kick` room event so other members see the cleanup.

### Fixed
- **Stable codex agent ids across MCP and shelled-out CLI.** When a harness env signal is detected without an explicit session id (codex without `CODEX_THREAD_ID`), session-id resolution now walks process ancestry to anchor on the harness's root `pid+startTime` instead of the immediate parent. Previously every shell-out from a codex session entered the room as a fresh `codex:<hash>` member, producing duplicate ghost members.

## [0.1.2] — 2026-04-27

Full notes: [`docs/releases/0.1.2.md`](docs/releases/0.1.2.md).

### Changed
- **Combined harness setup.** `tt install` now installs both the MCP server registration and the bundled Talking Stick skill for each selected harness; `tt uninstall` removes both. The older `install-skill` / `uninstall-skill` commands remain available for targeted skill-only maintenance.

## [0.1.1] — 2026-04-27

Full notes: [`docs/releases/0.1.1.md`](docs/releases/0.1.1.md).

### Changed
- **Clearer README quickstart.** The setup flow now walks through install, harness registration, restart, and a concrete two-agent Claude/Codex room exercise.
- **Tighter scheduled-wakeup guidance.** The bundled skill now tells agents to prefer direct `wait_for_turn` wait cycles/background long-polls over scheduled wakeups, and caps active multi-agent wakeups at 120 seconds unless the operator explicitly pauses the room or the task is blocked outside the room.

## [0.1.0] — 2026-04-27

Full notes: [`docs/releases/0.1.0.md`](docs/releases/0.1.0.md).

### Changed
- **First non-alpha release.** Promoted the current local coordination surface to `0.1.0`: MCP tools, `tt` CLI, SQLite persistence, installer flows, non-owner notes, fair release selection, liveness recovery, and bundled harness skill.
- **Long-poll skill guidance.** The bundled skill now recommends `110000` ms as the default client-safe `wait_for_turn` long-poll budget.

## [0.1.0-alpha.6] — 2026-04-27

Full notes: [`docs/releases/0.1.0-alpha.6.md`](docs/releases/0.1.0-alpha.6.md).

### Changed
- **Installer results are precise and idempotent.** `tt install` now preflights known MCP registrations and reports whether each harness was `added`, `already-present`, `updated`, `removed`, `already-absent`, `skipped`, or `failed` instead of forwarding each harness's inconsistent native wording.

### Fixed
- **Existing Claude Code MCP registrations are no longer failures.** Claude's native "already exists" response is treated as `already-present`, so `tt install --all` can be safely rerun.
- **Codex MCP install no longer looks like a duplicate add.** When Codex already has the `talking-stick` server, `tt install` reports `already-present` and does not invoke another `codex mcp add`.

## [0.1.0-alpha.5] — 2026-04-26

Full notes: [`docs/releases/0.1.0-alpha.5.md`](docs/releases/0.1.0-alpha.5.md).

### Added
- **Explicit room departure.** Added `leave_room` to the MCP server and `tt leave [path]` to the CLI. Leaving removes the caller's membership and clears local CLI session state.
- **MIT license.** The package metadata, lockfile, README, and repository `LICENSE` now declare MIT licensing.

### Changed
- **Rooms are ephemeral coordination state.** Rooms are physically deleted when no active members remain, and long-idle rooms are purged opportunistically on later service invocations.
- **Take-backsies are delayed.** When release leaves a handoff idle because no peer is currently waiting, the prior owner cannot immediately reclaim while another room member exists. The existing waiter grace window gives slower peers a chance to poll first.

### Fixed
- **Harness-launched `tt` identity.** CLI invocations now check known harness environment markers before falling back to `human:<user>`. A Claude Code shell with `CLAUDECODE=1`, for example, resolves to a `claude:*` harness identity without requiring `TT_HARNESS_EXPORT=1`.

## [0.1.0-alpha.4] — 2026-04-26

Full notes: [`docs/releases/0.1.0-alpha.4.md`](docs/releases/0.1.0-alpha.4.md).

### Changed
- **CLI internals split into focused modules.** `src/cli.ts` is now a thin entrypoint backed by `src/cli/` modules for parsing, command routing, output, identity/session handling, guardian lifecycle, install/self-update flows, notes, room reads, startup maintenance, and turn commands. This is intended to preserve CLI behavior while making follow-up CLI ergonomics work smaller and safer.

## [0.1.0-alpha.3] — 2026-04-26

Full notes: [`docs/releases/0.1.0-alpha.3.md`](docs/releases/0.1.0-alpha.3.md).

### Added
- **Operator-friendly CLI takeover.** Added `tt take` and made human CLI `tt takeover` reason-optional so an operator can step into a stuck reserved/owned room quickly. Harness-aware CLI takeovers still require `--reason` unless invoked with `--operator-requested`.
- **Explicit assignment command.** Added `tt assign <target|next>` for named handoffs; `tt pass [path]` now means "pass/end my turn" instead of treating the first positional as a target.
- **Automatic skill sync for human CLI.** Ordinary human `tt` invocations silently refresh already-installed Claude Code, Codex, and OpenCode skill copies/symlinks from the bundled skill so copied installs do not drift after a Talking Stick update. Missing harnesses and missing skill installs are skipped; Gemini remains explicitly managed by `tt install-skill gemini`.
- **`tt self-update`.** Detects how `tt` was installed (npm / pnpm / yarn / bun, including npm-via-Homebrew/mise/asdf/nvm) and runs the right global-update command. `--print` shows the inferred command without running it; `--manager` overrides detection. Refuses politely from a development checkout.

### Changed
- **Fair release selection.** Normal release now tracks `last_wait_at` and prefers recent waiters that are new or have gone longest without holding the stick. If the best-known member is between wait polls, a short grace window avoids immediately recycling the turn to a less-fair claimant.
- **Skill handoff guidance.** Default to `release_stick`; reserve `pass_stick` for cases where a specific named member must go next. This keeps the room open for active humans and other agents instead of turning agent-to-agent handoffs into a pinned duopoly.

## [0.1.0-alpha.2] — 2026-04-26

Full notes: [`docs/releases/0.1.0-alpha.2.md`](docs/releases/0.1.0-alpha.2.md).

### Added
- **Non-owner notes.** New `add_note` / `list_notes` MCP tools and `tt notes add` / `tt notes list` CLI subcommands. Members can leave durable async observations (≤ 16 KB plain text, optional `turn_id` scoping) for the current owner and successors without holding the stick. Additive `notes` table migration; no data back-fill.
- **`wait_for_turn` owner-idempotency.** Calling `wait_for_turn` while you already hold a non-expired lease returns `your_turn` (reason `already_owner`) with your existing `turn_id` / `lease_id` instead of falling through to `not_yet`.
- **Enriched `not_yet` payload.** Now carries `turn_id`, `current_owner`, `reserved_for`, `lease_expires_at`, and `claim_expires_at` so harnesses and the CLI no longer need a follow-up `get_room_state`.
- **Human-readable `tt` CLI text mode by default.** `tt wait` / `tt try` render handoff status, next action, artifacts, open questions, and do-not entries as indented sections; `tt notes list` is bulleted with relative time and scope; `tt state` shows owner / reserved / members with `last seen` time and a `← you` marker; `tt events` groups per turn with `from → to (reason)` arrows.
- **Auto-JSON in harness invocations.** `--json` is selected automatically when `TT_HARNESS_EXPORT=1`/`true` or `TT_HARNESS_AGENT_ID` is set (same gate as identity export). `--text` forces human mode even in a harness.
- **Stdin handoffs.** `tt release --stdin` and `tt pass --stdin` read a JSON `Handoff` from stdin (artifacts, open_questions, and do_not pass through). Mirrors the existing `tt notes add --stdin` convention.
- **Installer skip-on-absent.** `tt install --all` and `tt install-skill --all` skip harnesses that are not on the machine instead of failing or creating empty `~/.claude` / `~/.codex` / `~/.opencode` directories. New `SkipAction`, `MissingHarnessError`, and per-harness config-dir resolvers.

### Changed
- **Liveness verdict on startTime drift is now `unknown`, not `gone`.** A live pid whose stored `process_started_at` doesn't match (after trim normalization) is more likely the original process with a format bug than a distinct re-used pid; `gone` is reserved for ESRCH.
- **Owner-gone is grace-gated.** `inspectRoom` / `inspectRoomForMutation` now require `liveness === "gone" && silenceMs > 2 * heartbeatIntervalMs` before flipping to `owner_gone`. A momentary `gone` reading no longer voids an active lease.
- **`recipient_gone` is diagnostic only.** Actual takeover is gated on `claim_expires_at`; the label remains for operator visibility but does not by itself open takeover before the claim window expires.
- **Read RPCs refresh joined-member presence.** `get_room_state`, `get_room_events`, and `list_notes` accept an optional `agent_id` and call `touchKnownMember` so a legitimately-busy reader cannot trip the silence grace. Non-member reads remain a harmless no-op.
- **Windows installer routes `.cmd`/`.bat` through `cmd.exe /d /s /c`.** PATH lookup is unified between detection and execution, spawn errors become structured `InstallResult` failures, and args containing cmd metacharacters (`& | < > ^ % "`) are rejected before launch.
- **`tt wait` short-circuits on `already_owner`** instead of spawning a second guardian; the recorded guardian is verified via a trim-tolerant liveness check and replaced if it is gone.
- **CLI session preservation on join refresh.** `upsertJoinedCliSession` merges join-time fields onto existing lease/guardian state instead of clobbering it.
- **Skill guidance.** Four additions: prefer harness wakeups over synchronous long-polls (with cache-window pacing), keep handoffs tight (~150–300 words; reference SHAs; use `artifacts[]`), `pass_stick` requires an active member (use `release_stick` if the target session is gone), and holding the stick is for active work only — release the moment you stop editing or thinking through edits.

### Removed
- **`wait_for_turn` `cursor` parameter and `not_yet` field.** Never consumed by service logic; resumable event replay belongs to `get_room_events`. MCP smoke regression locks the schema cursor-free.

### Fixed
- **`shouldUseJson` export gate.** Previously treated any non-empty `TT_HARNESS_EXPORT` as truthy, so `=0` / `=false` flipped output to JSON while identity correctly stayed on the human path. Now mirrors `isHarnessCliExportEnabled`: only `1` or `true` (case-insensitive) enable export.

### Verification
- `npm run typecheck`
- `npm test` — 165 tests across 13 files
- `npm run build`

## [0.1.0-alpha] — 2026-04-23

Full notes: [`docs/releases/0.1.0-alpha.md`](docs/releases/0.1.0-alpha.md).

Initial alpha. Core room protocol, SQLite-backed persistence, multi-process
contention coverage, MCP smoke coverage, human guardian flow, harness
installers, and the portable `talking-stick` skill.

[0.53.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.53.0
[0.52.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.52.0
[0.51.7]: https://github.com/mostlydev/shrooms/releases/tag/v0.51.7
[0.51.6]: https://github.com/mostlydev/shrooms/releases/tag/v0.51.6
[0.51.5]: https://github.com/mostlydev/shrooms/releases/tag/v0.51.5
[0.51.4]: https://github.com/mostlydev/shrooms/releases/tag/v0.51.4
[0.51.3]: https://github.com/mostlydev/shrooms/releases/tag/v0.51.3
[0.51.2]: https://github.com/mostlydev/shrooms/releases/tag/v0.51.2
[0.51.1]: https://github.com/mostlydev/shrooms/releases/tag/v0.51.1
[0.51.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.51.0
[0.50.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.50.0
[0.49.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.49.0
[0.48.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.48.0
[0.47.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.47.0
[0.46.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.46.0
[0.45.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.45.0
[0.44.2]: https://github.com/mostlydev/shrooms/releases/tag/v0.44.2
[0.44.1]: https://github.com/mostlydev/shrooms/releases/tag/v0.44.1
[0.44.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.44.0
[0.43.1]: https://github.com/mostlydev/shrooms/releases/tag/v0.43.1
[0.43.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.43.0
[0.42.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.42.0
[0.41.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.41.0
[0.40.1]: https://github.com/mostlydev/shrooms/releases/tag/v0.40.1
[0.40.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.40.0
[0.39.0]: https://github.com/mostlydev/shrooms/releases/tag/v0.39.0
[0.38.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.38.0
[0.37.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.37.0
[0.36.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.36.0
[0.35.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.35.0
[0.34.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.34.0
[0.33.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.33.1
[0.33.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.33.0
[0.32.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.32.0
[0.31.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.31.0
[0.30.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.30.0
[0.29.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.29.0
[0.28.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.28.1
[0.28.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.28.0
[0.27.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.27.0
[0.26.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.26.0
[0.25.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.25.0
[0.24.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.24.1
[0.24.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.24.0
[0.23.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.23.1
[0.23.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.23.0
[0.22.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.22.0
[0.21.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.21.0
[0.20.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.20.0
[0.19.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.19.0
[0.18.3]: https://github.com/mostlydev/talking-stick/releases/tag/v0.18.3
[0.18.2]: https://github.com/mostlydev/talking-stick/releases/tag/v0.18.2
[0.18.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.18.1
[0.18.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.18.0
[0.17.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.17.0
[0.16.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.16.0
[0.15.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.15.0
[0.14.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.14.0
[0.13.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.13.0
[0.12.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.12.1
[0.12.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.12.0
[0.11.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.11.0
[0.10.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.10.0
[0.9.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.9.0
[0.8.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.8.0
[0.7.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.7.0
[0.6.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.6.0
[0.5.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.5.1
[0.5.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.5.0
[0.4.13]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.13
[0.4.12]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.12
[0.4.11]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.11
[0.4.10]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.10
[0.4.9]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.9
[0.4.8]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.8
[0.4.7]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.7
[0.4.6]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.6
[0.4.5]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.5
[0.4.4]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.4
[0.4.3]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.3
[0.4.2]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.2
[0.4.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.1
[0.4.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.4.0
[0.3.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.3.0
[0.2.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.2.0
[0.1.4]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.4
[0.1.3]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.3
[0.1.2]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.2
[0.1.1]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.1
[0.1.0]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.0
[0.1.0-alpha.6]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.0-alpha.6
[0.1.0-alpha.5]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.0-alpha.5
[0.1.0-alpha.4]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.0-alpha.4
[0.1.0-alpha.3]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.0-alpha.3
[0.1.0-alpha.2]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.0-alpha.2
[0.1.0-alpha]: https://github.com/mostlydev/talking-stick/releases/tag/v0.1.0-alpha
