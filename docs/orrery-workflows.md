# Orrery workflow and verification matrix

G47 reconciled at `a586872` (after R `#540`, M `#541`, C `#544`, T `#546`, and G46 `#538`/`#539`/`#542`/`#543`/`#545`). Each row is a user story from the operator's point of view. The last column names the slice and verification status; observed browser passes, source-only unit coverage, terminal-only boundaries, and remaining gaps are separated explicitly below. Keep existing entry points usable during migration.

- **R** owns conversation and reading. **M** owns the clearing, navigation and attention. **C** owns contextual controls, assignment and lifecycle. **T** owns authorized traffic. **G46** owns harness-specific switches. Staffing follows the room's posted stages.
- In replacement paths, Room means cap → Conversation, Member means mark or Members → exact ID, Keeper means named group or room breadcrumb. Each opens the right panel on desktop and a sheet on phone. More opens the corresponding object's menu. Each named target is a keyboard button with a visible focus ring. Tab reaches controls, Enter or Space activates, Escape dismisses the innermost layer and focus returns to its opener. No drag, hover, color, canvas or animation is required.
- Every write requires the current theme declaration, authenticated portal and action availability, server authority, and an exact target. Keep operator restrictions and all existing server confirmations. Hide unavailable operations or explain the refusal. Disable double submits. For uncertainty, preserve drafts and request identity, check status and never silently repeat. A stale identity, inbox or generation requires fresh selection. Revalidate after reconnect. Never turn inspection, focus, drag or navigation into an implicit send.
- Baseline sources are src/portal/actions.ts (actionInfo, parser and dispatch), src/portal-model.ts (needs and menus), themes/orrery/theme.json, theme.js and themes/portal.js. The 36 catalogue rows below include conditional and dormant paths. Presence in a manifest does not prove reachability.

## Action catalogue

| Action | Today → desired outcome | Desktop, phone and keyboard | Guard or recovery | Owner and check |
|---|---|---|---|---|
| `room.start` | Orbit + → start at a folder with selected agents | Group or Unassigned → Start room → folder search → choose harnesses and permissions | Ignore stale search responses, honor launch availability and restricted choice. Existing folder opens or restores. Keep partial errors | C · new, duplicate, missing and partial |
| `room.invite` | Add member or /invite → invite to active room | Room → Members → Add or command | Show unavailable harness reason and access scope. Recheck room | C · restricted and failed invitation |
| `room.message` | Composer → broadcast, directed or urgent delivery | Room → composer and completion list | Recheck recipients and byte limit. Keep unsent text on failure. Distinguish accepted from delivery | R · single, group, lost, interrupt |
| `keeper.message` | Keeper sheet or private composer → private delivery | Keeper → conversation or Room → private recipient | Bind actual inbox and alias. Refuse replacement or mixed audience. Keep separate draft | R · rename, alias reuse, switch back |
| `room.up` | Down worker notice or /up → recover worker-bound room | Decision → Bring up → confirm | Down state and worker must still match. Missing folder is separate | C · wrong worker, stale, success |
| `room.reopen` | Down room menu → reopen a specific attempt | Room → More → Reopen → confirm | Match attempt, refuse if moved or already changed | C · replace attempt before submit |
| `room.close` | Room menu or /archive → close and archive or delete | Room → More → review roster and consequence → confirm | Pin name, roster and open work. Distinguish reversible archive from permanent delete. Show remaining work | C · membership changes mid-confirmation |
| `room.archive` | Direct legacy action recognized by /archive. Current menu prefers close | Room → More → Close room or command | Use supplied action only. Never bypass close checks | C · legacy vs active roster |
| `room.restore` | Archive, folder match or /restore → recover room | Archive → room → Restore | Require archived identity. Refuse ambiguous names | C · duplicate folder and stale archive |
| `room.delete` | Archive menu → permanently delete eligible history | Archive → More → Delete last → confirm | Match name. Show blocking records or offered close flow | C · disabled reason and cancellation |
| `keeper.open` | New keeper panel → open supported external harness | Map → New keeper → alias and harness | Reject collision or unavailable launch. Show startup, fallback line to paste and failure | C · duplicate alias, unavailable app |
| `keeper.start` | New keeper panel → start managed keeper | Map → New keeper → managed and access | Explicit full access choice, verify server readiness | C · restricted and unavailable daemon |
| `keeper.assign` | Drag, room chooser or /keeper set or clear → change room ownership | Drag or Room → Move → preview old and new owner → confirm | Preview that pending keeper deliveries fail when ownership changes. Pin source assignment revision and target inbox. Recheck room and both endpoints on server. Cancel or stale keeps original. Refresh after uncertain result | C · drag, tap, keyboard, collision, concurrent move |
| `keeper.unassign` | Keeper room menu → detach matching keeper | Keeper → room → Move → No keeper | Recheck owner alias. Never detach a replacement | C · stale owner and standalone result |
| `keeper.rename` | Keeper menu → edit alias | Keeper → More → Rename | Pin inbox, refuse collision. Follow same identity and surface stale remote title | C · rename while drafting |
| `keeper.restart` | Server keeper menu → resume or restart | Keeper → More → offered remedy → confirm | Respect stopping and holds. Never infer a successful resume | C · held and stopping |
| `keeper.stop` | Managed Remove keeper → stop managed keeper | Keeper → More → read scope → confirm | Distinguish managed stop from unregister. Show pending stop | C · cancel and delayed stop |
| `keeper.remove` | Keeper menu → remove registration | Keeper → More → Remove last → confirm | Match inbox. Respect room associations and refusal reasons | C · replacement and assigned rooms |
| `member.remove` | Room member menu or /kick → remove eligible member | Member → More → Remove → confirm | Match joined_at. Never remove a rejoined namesake | C · lost, live and rejoined |
| `worker.resume` | Hold remedy or stopped worker Start → resume | Member or decision → Start or Resume | Resolve auth externally first. Match offered record and version | C · auth, paused, stopped |
| `worker.restart` | Queue or long-tool notice, held remedy or retired Start → restart | Decision or Member → review session impact → confirm | Distinguish same-session restart and explicit fresh start. Respect stale worker | C · long tool, queue, retired |
| `worker.set_model` | Member or managed keeper inspector → switch, reset, cancel or revert | Member or Keeper → Model → choice, timing, continuity and confirmation | Operator only. Fence identity, version, session and choice. Busy, stale, unknown, unsupported and failure stay distinct | G46 · inspect preserves draft, explicit Mention edits it, reset and cancel |
| `worker.ack_reminder` | Held delivery notice → prompt to acknowledge | Decision → review exact delivery → confirm | Pin token, worker and aligned room. Keep manual remedy for mismatch | C · token drift and no resend |
| `worker.pause` | Catalogue action and label, no routine pause producer found | Member → More only if server offers pause | Confirm. Do not manufacture availability | C · offered vs absent |
| `worker.stop` | Running worker menu → stop | Member → More → Stop → confirm | Check desired version and room. Keep record for restart | C · changed version |
| `worker.remove` | Stopped worker menu → remove record | Member → More → Remove last → confirm | Never remove a running or replaced record | C · stopped, missing folder, running |
| `worker.stop_remove` | Attached member menu → stop and remove | Member → More → review combined effect → confirm | Recheck worker and member identity. Show partial failure | C · worker changed mid-confirm |
| `blocker.answer` | Needs Answer or /resolve → send a resolution | Bubble, edge or needs list → exact blocker → expand → answer | Enter sends, Shift+Enter newline, Escape cancels. Keep edits on rejected send | M · observed pass (#541) + unit |
| `blocker.confirm` | Reconfirm need Keep → confirm open blocker after reopen/resume | Decision → Keep (single exact `B<n>`, `ALL` rejected 400) | Operator-only portal check through `confirmBlockers`; preserves once-per-blocker rule; leaves question open | M · observed pass (#541) + unit |
| `goal.confirm` | Conditional Keep in goals or needs → reconfirm | Room → goals or decision → Keep if offered | Unreachable today. Current service carries goals forward. No invented pending state | C · conditional contract |
| `goal.close` | Goal actions → record outcome and evidence | Room → goals → done, failed or withdrawn → evidence | Refuse missing evidence or stale goal. Keep form on failure | C · each outcome and linked goals |
| `portal.restart` | Build control → restart portal | Header → build → review and confirm | Match build, reconnect and verify version | M · stale build and reconnect |
| `portal.update.check` | Version menu → check updates | Header → version → Check | Respect disabled updater and busy state | M · current, available and offline |
| `portal.update.build` | Update menu → prepare candidate | Header → Update → Build | Pin candidate. Show progress or build error | M · failed and ready |
| `portal.update.install` | Update menu → install reviewed candidate | Header → Update → impact → confirm | Match from, to and confirmation. Reconnect without resending | M · changed version and recovery |
| `portal.update.discard` | Update menu → discard candidate | Header → Update → Discard | Match prepared candidate | M · stale candidate |

## Navigation, reading and local interactions

| Story | Current entry → replacement on desktop, phone and keyboard | Failure or alternative | Owner and verification |
|---|---|---|---|
| Know whether I can act | Header connection and build → persistent connection status | No token, loading, failed, retrying, read-only, stale build and empty fleet remain legible. Gate mutations | M · disconnect mid-confirm and recover |
| Find a room and understand ownership | Fleet rings and labels → named groups, Find room, pan, zoom, fit and standalone caps | Keyboard list and touch controls work without graphics. Stable names and positions across order changes | M · 1, 7, 26 rooms, overflow, resize, reduced motion and renderer loss |
| Locate an agent | Focus orbit or narrow list → cap marks or Members list with full accessible name | Distinguish same harness and same-name agents. Show stick, queue, hold age, lost and public task or unknown | M · reorder, replacement, draft untouched |
| Inspect a keeper | Orbit name, room link or keeper panel → group sign or breadcrumb | Show assigned rooms, sets, remote link/title, status, access and holds when offered. No implicit launch | C · external vs managed, renamed and gone |
| Read room work | Header goals, shared links and member details → room summary and expandable work list | Keep room and shared goal scope, evidence and status separate. Do not derive activity from private text | C · no goals, many goals and missing linked room |
| Reach a decision | Needs dock and room link → compact count, Show all, room bubble or edge beacon | Pin room and need IDs, retain informational, unlocated, lost and missing-folder remedies. No action on jump. No substitution after resolution | M · one jump and one Back, dense queue, stale decision |
| Return to work | Fleet Back, sheet close, backdrop and Escape → Back restores decision origin. Close and /rooms exit to fleet | Restore camera, tab, member, reader anchor, draft and keyboard focus. Escape dismisses confirmation and editor first | M · mobile body scroll, renamed room and IME |
| Resize for reading | Sheet grip, arrows and double-click reset → retain plus Expand and Map | Clamp saved width. Phone sheet expands and collapses with buttons. Keep composer and last visible line reachable | R · keyboard resize, rotation and storage denied |
| Choose a theme | Header switch → authenticated POST /api/v1/theme with handoff | Explicitly preserve supported room or inbox and draft only. Reject wrong origin, stale identity or missing theme. No private draft to public box | M · Basic, Lens, installed themes and return |
| Control my audience | Room and private segments, direct keeper sheet, @ completion → scoped composer | Match live prefixes, lost names and explicit IDs. No mixing keeper with room. Escape // and ignore mail or code. Pin draft by actual inbox | R · collisions, multiple recipients, alias replacement |
| Edit without sending | Completion list → arrows, Tab or Enter to accept, Escape closes list. Enter or Cmd/Ctrl+Enter sends otherwise | Shift+Enter newline. Preserve IME, caret, size limit and edits during request. Failed actions allow safe retry | R · touch suggestion, no accidental submit |
| Follow or pause | Room thread and latest jump → Conversation, anchor by message and pixel offset, unread and Jump | Keep reading position on burst, reconnect, page, expansion and Back. Signal gaps and retry missed pages | R · 10k history, delayed older page, duplicates and bursts |
| Read long answers | Existing message text and links → safe Markdown, tables, folded code and diff, copy, wrap, block search and next/previous match | Plain text on malformed input. No HTML execution, untrusted fetch or unsafe links. Copy failure retains selection. Bound rendering | R · 2k lines, malicious text, phone, keyboard, reader close |
| Read private history | Keeper conversation → same reader on authorized inbox | Close subscriptions on exit. Never merge private messages into room or packet history | R · replaced alias and missed refresh |
| Inspect real exchanges | New → Messages history or hover, focus or tap a packet → authorized detail and endpoint | Only actual authorized keeper↔room exchanges (including cross-group asks and replies where the caller is a visitor to the target room) and, when a real direct transport exists, independently proved keeper↔keeper exchanges. Never turn an addressed room into a fictitious keeper endpoint, infer from topology, or replay on reconnect. Static history for missed, dense or reduced motion | T · deny private body and metadata, duplicates, pagination, removed target, cross-group |
| Recover from uncertain actions | Existing intent, error and retry controls → inline status at original target | Revalidate payload and request key. Never retry against a replacement or clear later edits | C · lost response, repeated click and changed target |

### Composer command coverage

Keep the eleven local command families in the same composer on both sizes. Each command uses the same checks as its corresponding button. Test completion, invalid arguments, unavailable actions and preserved drafts with the Orrery and portal-client suites.

| Command | Intended outcome and alternate path | Owner and failure check |
|---|---|---|
| /rooms | Leave to fleet, including during a decision | M · close, not decision Back |
| /go | Open named room via Find | M · ambiguous or missing |
| /help | Show available commands locally | R · no send |
| /bottom | Resume latest messages | R · unread clears at latest |
| /resolve | Answer exact blocker via decision | M · stale ID |
| /invite | Add a member via picker | C · unavailable harness |
| /keeper | Inspect, set, clear or message through Keeper and Move | C · alias drift and private draft |
| /archive | Review offered close or archive | C · roster changed |
| /restore | Return archived room | C · wrong name |
| /kick | Open removal for exact member | C · stale membership |
| /up | Bring up eligible room | C · unavailable or replaced worker |

Also retain message routing shortcuts /to, /dm, /msg, /all, /room, /interrupt, /int, @everyone, @all and urgent !@ addressing. Console-only commands such as /roles, /gc, /attach and /quit must give a local explanation without posting text. Model commands in terminal chat and server CLI correspond to the inspector. No new authority follows from a portal control.

## Verification status, coverage boundaries, and remaining gaps

### Observed browser and isolated acceptance passes
- **G46 model inspection & switching (`#538` Codex `4d3459e`, `#539` Claude `37e18c1`, `#542` OpenCode `7b0764e`, `#543` Grok & Antigravity `c70abae`, `#545` F4 pin holds `57d96a2`)**:
  - Managed Codex, Claude (workers + keepers), OpenCode (under OAuth gate + live/restart-only per-choice eligibility), Grok ACP, and Antigravity ACP expose observed **Thread** vs **Last turn** with evidence source, live vs restart-same-session vs restart-fresh timing/continuity previews, fenced commits, cancel/revert, and honest unsupported paths for external sessions.
  - Verified via isolated Chromium walkthroughs on each PR head plus isolated real-binary zero-prompt checks (Codex, Claude, OpenCode, Grok `1.0.112`, Antigravity `1.5.30`) and `tests/worker-model.test.ts` / `tests/server-{codex,claude,opencode,grok,antigravity}.test.ts`. Inspecting a member never mutates an unsent draft; **Mention** is explicit.
- **G47-R reader (`#540` `deb0c4a`)**: observed offline Chromium passes at `1360×850` and `390×844` (10k message paging, paused burst unread jump + gap retry, safe GFM tables with escaped `<img src=x>` / `<script>`, 2k-line folded diff/code modal search/wrap/Escape, keeper inbox isolation on alias move, draft preserved).
- **G47-M clearing map & decisions (`#541` `7b50c3b`)**: observed offline Chromium passes across 26 rooms, touch, keyboard, canvas-unavailable fallback, reduced motion, same-name members, pinned decisions, working `blocker.confirm` (Keep), and `← Back` restoring origin and draft.
- **G47-C contextual controls & fenced move (`#544` `7cad085`)**: observed offline Chromium passes for Move preview (pending/in-flight delivery disclosure, unreachable target note, Escape cancel with 0 calls, incomplete-preview refusal, keeper-sheet Unassign + concurrent drift refusal, phone 390px) plus `tt chat` interactive picker & `/keeper` commands (short-panel resize guard in `100×24` and `40×10`).
- **G47-T authorized traffic (`#546` `a586872`)**: observed offline Chromium passes at `1360×850`, `reducedMotion: "reduce"`, and `390×844` (initial fetch failure → Retry recovery, event-time `cross-group` badge preserved across room moves, `Delivered` vs `Acknowledged` badges, hover/focus `#traffic-preview`, pinned `#traffic-detail`, `traffic_removed` on unregister/GC, replay/status-update motion suppression, strict exclusion of private operator conversations and digest bodies).
- **Integrated multi-room pass (`a586872` + polish follow-up)**: exercised 2 keeper groups (`atlas`, `beacon`) + unassigned (`sandbox`), 6 rooms, dense Markdown/table/diff during live arrivals, member inspection, attention dock, and cross-group Messages together on `1360×850`, `390×844`, keyboard, and reduced motion; fixed `#traffic-panel` contrast and dynamic visible dock clearance, `<dialog class="snippet">` Escape handling from `<input type="search">` and document level, `.cap-seats`/`.map-alert` glide lockstep, room accessible name keeper ownership (`Keeper <alias>` / `No keeper`), slash-draft preservation when clicking Private, narrow phone top-bar wrapping (`scrollWidth <= 390` with sheet open and closed), phone table scroll wrapping, desktop keeper-group ring/pill clarity, `+ Keeper` visible label, legacy `"Keeper"` label deduplication, and `scripts/try/keeper-picker.sh` help text.

### Source-only and unit-tested coverage
- **Destructive / lifecycle / host-level mutations** (`portal.restart`, `portal.update.{check,build,install,discard}`, `room.delete`, `room.close`, `room.up`, `room.reopen`, `keeper.{open,start,restart,stop,remove,rename}`, `worker.{resume,restart,stop,remove,stop_remove,ack_reminder}`, `member.remove`, `goal.close`): verified via isolated Vitest suites (`tests/portal-{orrery,client,model,server,room-start,update,supervisor,lens,traffic}.test.ts`, `tests/room-goals.test.ts`, `tests/chat.test.ts`, `tests/keeper-picker.test.ts`) rather than mutating live host processes or sessions.
- **Dormant / conditional producers**: `goal.confirm` (current service carries goals forward without a pending reconfirm state) and `worker.pause` (no routine pause producer; shown only if offered by the server).

### Explicit remaining gaps
- **Direct keeper-to-keeper transport gap** · Today shrooms has no direct keeper-to-keeper messaging channel or durable keeper-to-keeper delivery table (`commands.messageKeeper` is strictly operator-only private chat). Cross-group traffic currently consists of a verified keeper messaging or asking another keeper's room (`keeper → room` and confirmed `room → keeper` reply return deliveries); an addressed room is never turned into a fictitious keeper endpoint. Claiming direct keeper-to-keeper parity requires a separate permission-aware direct route slice proposed and reviewed independently before packets can render keeper↔keeper exchanges.
- **Whole-conversation search** · Code/diff search operates inside a single opened block (`<dialog class="snippet">`); searching across an entire room or keeper conversation history remains a separate follow-up.
- **Single-member cap center hit target** · Member seat buttons (`.cap-seat`) sit centered on each mushroom cap for direct one-click member inspection; clicking the room label or outer cap rim opens the room conversation.
- **Verification** · Run `tests/portal-{orrery,client,model,server,room-start,update,supervisor,lens,traffic}.test.ts`, `tests/worker-model.test.ts`, `npm run typecheck`, `npm run build`, and full CI. Use isolated browser fixtures and actual served assets. Never exercise live actions for these tests.

### Terminal boundaries and recovery

The following are surface equivalents or explicit exclusions. Unsupported slash input must stay local and explain the alternative. A surface equivalent does not imply that the command itself is parsed.

| Terminal intent | Portal route or reason to remain in the terminal | Owner and negative check |
|---|---|---|
| /blockers, /blockers confirm | Needs → expand, answer or Keep once available | M · no Keep on a resolved question |
| Withdraw an open blocker | tt blocker withdraw requires a joined member and reason in the CLI. No portal withdrawal authority | C · never substitute Answer or Keep |
| /goals, /set | Room → goals and shared links. Set administration stays in chat | C · no fabricated set mutations |
| /members, /who | Members and worker state. Session identity diagnostics stay in chat | C · distinguish same-name members |
| /roles, /handoff | Role assignment and turn handoffs stay in room chat. Display stick holder including human fallback | M · no inferred write authority |
| /model, /worker | Member or managed keeper inspector and offered lifecycle actions only | G46 · inspect without sending or changing draft |
| /ack | Held delivery → copy exact CLI remedy or send reminder. A reminder cannot acknowledge on another agent's behalf | C · token replacement, clipboard refusal and stale completion after menu closes |
| /unread, /older | Conversation → unread jump or page older messages | R · SSE gap, missed burst, no duplicate rows |
| /snapshot | Current live state and reconnect indicator. Diagnostic export stays in terminal | M · degraded connection |
| /delete | Room or archive menu with target-specific confirmation | C · no implicit deletion |
| /theme | Header theme chooser | M · in-flight or uncertain request prevents handoff |
| /gc, /attach, /quit, /clear | Maintenance, file transfer and terminal session controls stay in the terminal. Close sheet only changes view | R · no accidental post or history loss |

### Authority and confirmation handoff

- Room messages join as the portal observer and return an event sequence with separate delivery status. A posted event clears only the submitted draft even when delivery is held. Keeper messages go from the operator to the pinned private inbox. Queued or delivered accepts that submission. A held or refused private message keeps the draft.
- Answer sends an operator message resolving one blocker. Keep should invoke the existing confirmBlockers operation as the portal operator with a single validated ID. The service also permits members and the designated keeper independently. Withdrawal requires membership and a reason under withdrawBlocker. No change to service authority or recurrence.
- Assign and clear require the operator. Preserve the room-member exclusion, destination inbox check and existing unassigned precondition. A new source revision check must run inside the same write transaction as the move. Removing a registration releases its rooms. Show this before confirmation.
- The baseline server always requires explicit confirmation for «room.up», «room.reopen», «room.delete», «room.close», «keeper.restart», «keeper.stop», «keeper.remove», «member.remove», «worker.restart», «worker.ack_reminder», «worker.pause», «worker.stop», «worker.remove», «worker.stop_remove», «portal.restart», «portal.update.install». In addition, worker model restarts require mode-specific confirmation and room starts and invitations must honor full-access confirmation when requested. Keep trust and permission settings unchanged. The portal must never treat a disabled or absent menu item as approval.

## Integration design and release checks

1. **Reader**. Keep the composer and its recipient bindings mounted while the reader changes size. Keep stable keyed message rows for the visible page. Store an anchor (sequence and offset), high-water mark, paused state and active search per room. Validate inbox identity again on every private history response and discard private content on departure. Use the existing room before cursor and a compatible opt-in private cursor. On reconnect, fetch successive pages until overlap or a proved start of history. Event numbers are sparse. Do not infer missing message counts by subtraction. Distinguish loading, exhausted and failed pages and retry from the same cursor. Build text nodes from bounded parsed tokens. Preserve source for copy. Test the 10,000th message, a 2,000-line snippet, a reconnect gap larger than a page, focus and scroll during bursts.
2. **Map**. One top-down moss clearing with fixed channels, banks and roots. Derive stable contiguous keeper areas from identities and footprint sizes. Keep standalone rooms selectable. Give each room one round cap with individual member buttons, visible status and a readable task. Put overflow in the same Members list. Use the same projected screen anchors for graphics, accessible controls, decisions and route endpoints. Pin camera and positions across status updates. Fit on request. Render on demand. Use a labeled DOM layout if graphics fail. Test reordered snapshots, new rooms, long names, very narrow touch, keyboard inspection and motion disabled.
3. **Context**. Drag and Move share a preview and commit function. Read source, destination and consequences aloud. Refuse changed assignments even after an intervening move back. Avoid optimistic reassignment. Keep the previous group visible until the authoritative response. Test replacing a keeper while the preview is open, lost response, pending deliveries, cancellation, rejected moves and safe return.
4. **Messages**. Require a durable event, a verified origin and an actual recipient for each route. Keep historical identity separate from current aliases. Do not infer an exchange from an assignment, a queued wake, a shared room or an operator's private keeper conversation. Project only authorized records on the server. If endpoint evidence is missing, omit the route. Preserve the transcript. Use a bounded history with stable identifiers and a cursor, deduplicate live and replayed events and animate only new exchanges. Test all directions including cross-group exchange, alias reuse, crowds, missed frames and no private payloads or metadata entering the wrong scope.

The baseline shared client reads the last 50 room messages by default and Orrery displays 30. The room history endpoint already supports before. Keeper history at baseline accepts only a limit. The private keeper stream is operator-to-inbox history. It is not a source for keeper-to-keeper packets. New optional capabilities must preserve old callers and the existing theme permission boundary.
