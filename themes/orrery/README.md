# Orrery Theme Rules

## Chat Surface Parity Rule

Orrery's chat surface mirrors `tt chat` (`src/cli/chat-format.ts`, `src/cli/chat-view.ts`, `src/cli/chat.ts`). Any intentional difference between Orrery and `tt chat` must have a stated reason documented here.

### Shared behavior

- **No recipient dropdown.** Typing a message with no `@mention`, or with `@everyone` / `@all`, sends one room-wide message reaching every agent.
- **Directed mentions.** Named `@mentions` narrow the message: one member sends with `to_agent_id`; multiple members send one shared message with `to_agent_ids`. Live matches win over lost members and matching live prefixes fan out identically to `tt chat`; a lost member matches when no live member matches and a single lost member matches. Unknown or ambiguous lost selectors are refused inline without clearing the draft.
- **Urgent delivery.** `!@name`, `!@everyone`, and `/interrupt [@agent] <text>` send with `delivery_hint: "interrupt"`.
- **Escaping.** `//...` sends a literal leading `/`. Mentions inside `` `code` `` spans and email addresses (`a@b.com`) stay plain text.
- **Completions.** Typing `@` or `!@` opens suggestions above the composer (`↑`/`↓` choose, `Tab`/`Enter` accept without sending, `Escape` closes only the popup, IME composition is never intercepted). Typing `/` opens supported slash commands and argument completions.
- **Keyboard sending.** `Enter`, `Cmd+Enter`, and `Ctrl+Enter` send when no completion popup is open; `Shift+Enter` inserts a newline.
- **Slash commands.** Orrery honors `tt chat` slash commands backed by portal actions or views (`/to`, `/all`, `/interrupt`, `/go`, `/rooms`, `/bottom`, `/resolve`, `/invite`, `/keeper`, `/archive`, `/restore`, `/kick`, `/up`, `/help`) using the same catalogue gating and confirmation steps as the menus. Console-only commands (such as `/roles`, `/gc`, `/attach`, `/quit`) print an inline note instead of sending room text.
- **Blocker answers.** Clicking **Answer** on a blocker card replaces the button in place with a single chat-style composer (`Enter` sends, `Shift+Enter` adds a line, `Escape` or emptying cancels, no extra Send/Cancel buttons). Long blocker text is clamped to 3 lines with on-demand expansion.

### Stated differences from `tt chat`

1. **`@<keeper-alias>` in the room composer.** In `tt chat`, `@` completes room members and `@everyone` only, and keepers are messaged with `/keeper message <alias> <text>`. Orrery also offers registered keepers in `@` completion so operators can address a keeper from the same box without a `"To"` dropdown.
   - **Collision rule:** room members and reserved broadcast words (`everyone`, `all`) always win. A keeper alias is completed (for `@` and `/to`) and resolved only when it is not a broadcast word and matches no room member under the same matcher used on submit (including prefix matches).
   - **No mixed targets:** combining `@keeper` with `@member`, `@everyone`, or `@all` in one message (or naming two keepers) is refused inline while keeping the draft intact, because keeper messages are private (`keeper.message`) rather than room events.
   - **Inbox pinning:** room drafts targeting a keeper (`@alias` or `/keeper message alias …`) pin that keeper's inbox id and pass `inbox` to `keeper.message`. If the alias is replaced by a different session, the draft stays intact and refuses to send until explicitly re-addressed.
   - `/keeper message <alias> <text>` remains supported identically to `tt chat`, including for keeper aliases shadowed by a room member or broadcast word.
2. **Clicking a member orb.** Selecting a member in the focus orbit (or narrow member list) inserts or appends `@<short-name> ` to the composer's leading mentions (deduped) so mouse and keyboard navigation stay one step from addressing multiple members.
3. **Keeper sheet composer.** When a keeper sheet is open directly, plain text sends privately to that keeper via `keeper.message` without requiring an `@` prefix; `/go`, `/rooms`, and `/help` remain available.

## Reading the clearing

Each house represents one room. The number on the roof counts members. The arcs show member states. The caption uses the room's open goal, or a count when several goals are open. Focus or hover over a crowded house to read the caption. A goal describes the room, so it is never presented as an individual member's assignment.

Open a room to see the named harnesses. A member keeps its place when the same roster arrives in a different order. When the server reports a turn phase, a short label describes it without displaying tool input or messages.

Select a numbered alert on a house or a directional alert at the edge to see that room's pending items. This opens the existing actions without running one. Back returns to the original selection and draft. Escape dismisses an open editor or confirmation first. Show all expands the full list, including notices and items without a room. On a phone the edge list scrolls horizontally.
