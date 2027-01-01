# Antigravity Desktop Keeper

Shrooms supports a dedicated **Antigravity Desktop** keeper (`antigravity_app` transport) using Antigravity Desktop's documented App-hosted Sidecars and `agentapi` CLI.

Antigravity Desktop is kept distinct from **Antigravity IDE** and **Antigravity CLI (`agy`)**. Neither IDE nor CLI sessions can register as `antigravity_app`.

## Setup (macOS)

1. Write the sidecar manifest once (never modifies `~/.gemini/config/config.json` or enables anything automatically):

   ```sh
   rooms keeper setup-antigravity
   ```

   This writes `~/.gemini/config/sidecars/shrooms-keeper/sidecar.json` pointing to the installed `rooms antigravity-sidecar` subcommand.

2. In **Antigravity Desktop**, open **Automations** and enable **Shrooms Keeper**.

3. Open a dedicated Antigravity Desktop chat outside any room and run:

   ```sh
   rooms keeper register <alias>
   ```

   Shrooms creates a short-lived one-time verification code and sends it to that exact conversation via the sidecar. Complete registration from that same chat:

   ```sh
   rooms keeper register <alias> --verify <code>
   ```

4. Designate rooms or saved sets as usual (`rooms keeper set <alias> --in <room>` or `--set <set>`).

> Other platforms (Linux, Windows) are currently untested for Antigravity Desktop sidecars.

## Security and Delivery Model

- **Fixed, content-free hints only:** The sidecar never accepts caller-supplied destinations, titles, or message bodies. On notification, it resolves the registered `conversation_id` read-only from `rooms.sqlite`, verifies binding/host, and calls plain `agentapi send-message` (never `--as-user`) with the fixed literal hint:
  `[talking-stick] Keeper <alias>: messages waiting. Run: rooms keeper inbox --json`
- **No `SidecarApp.run()`:** The sidecar listens on a `0600` Unix domain socket inside a `0700` directory with per-instance socket paths and instance-ID validation, exposing no unscoped `send-message` or `new-conversation` routes.
- **Identity binding:** Registration requires exact `ANTIGRAVITY_CONVERSATION_ID` (never `ANTIGRAVITY_TRAJECTORY_ID`, `ANTIGRAVITY_AGENT` alone, or Desktop shell PID alone), verified Antigravity Desktop process ancestry, and the one-time round-trip challenge. Sibling chats cannot read, ACK, or unregister another conversation's inbox.
- **Delivery vs. receipt:** `agentapi` exit `0` records `queued` only; receipt is recorded only when the registered chat runs `rooms ack <token>`. Missing sidecar socket is recorded as definitely unsent (retryable on sidecar startup); post-launch timeouts are `ambiguous` (never blindly resent).
- **Honest states:**
  - `reachable`: Desktop host process and sidecar are both live. This means Shrooms can wake the chat, not that it can act unattended without terminal approval.
  - `catch_up_only`: Registered Desktop chat whose sidecar or App is offline. Pending items stay durable and can be read via `rooms keeper inbox --json`.
  - `not_enabled`: Sidecar manifest is missing or not enabled in Antigravity Desktop > **Automations**.
- **Terminal sandbox note:** Antigravity Desktop's default terminal sandbox restricts access outside project folders. Shrooms never writes permission rules or creates a new store when blocked; if blocked, it reports the exact store path and asks to approve running outside the sandbox. By default, leave normal approval prompts active (do not add a broad `rooms` prefix allow rule). If unattended reading is desired, allow only the exact command `rooms keeper inbox --json`.

## Managed `agy` CLI Keeper (Deferred)

A server-managed `agy` CLI keeper (`Antigravity CLI (managed)`) is intentionally **not** included in this release. As of `agy` `1.6.7`, `agy acp` does not expose a command-allowlist or restricted-mode flag equivalent to Claude/Codex keepers without further isolated profile verification. It will be evaluated separately once restricted keeper execution can be proven.

## Maintenance Note — Rechecking Native Antigravity Inbox Support

- **Last checked:** `2027-01-01`
- **Checked versions:** Antigravity Desktop `2.43.1`, Antigravity CLI (`agy`) `1.6.7`
- **Official documentation checked:**
  - Sidecars & `agentapi`: <https://antigravity.google/docs/sidecars/>
  - Hooks: <https://antigravity.google/docs/hooks/>
  - Docs index: <https://antigravity.google/llms.txt>
  - Built-in `conversations` skill (`ConversationService` — no `SendMessage` RPC as of `2.43.1`)
- **What to recheck on each Antigravity Desktop / CLI update:**
  1. Whether Antigravity Desktop adds a native external inbox/channel API, a `ConversationService.SendMessage` RPC, or a documented `antigravity://` URL scheme for opening a dedicated keeper chat directly.
  2. Whether `agentapi` changes its CLI flags, cross-project `send-message` scoping, or `ANTIGRAVITY_AGENTAPI_EXE` / sidecar environment contract.
  3. Whether `agy acp` adds `--mode` / `--settings` or scoped tool-permission flags that allow safely running a restricted server-managed `agy` CLI keeper.
- **How to adopt newer native support without losing pending messages:**
  1. Keep all durable state (`keeper_inboxes`, `keeper_deliveries`, `visitor_reply_deliveries`, `keeper_blocker_checks`, `room_keepers`, `set_keepers`) in `rooms.sqlite` unchanged.
  2. Add the new native delivery adapter behind `deliverOutsideWake` while keeping `antigravity_app` readable and drainable via `rooms keeper inbox --json` until every pending unacknowledged delivery is acknowledged or migrated.
  3. Never delete or auto-retire unacknowledged `keeper_deliveries` during a transport upgrade; require explicit re-verification before moving an existing alias onto a new transport.
