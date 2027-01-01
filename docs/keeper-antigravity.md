# Antigravity Desktop Keeper

Shrooms supports a dedicated **Antigravity Desktop** keeper (`antigravity_app` transport) using Antigravity Desktop's documented App-hosted Sidecars and `agentapi` CLI.

Antigravity Desktop is kept distinct from **Antigravity IDE** and **Antigravity CLI (`agy`)**. Neither IDE nor CLI sessions can register as `antigravity_app`.

## Setup (macOS)

### Recommended: Ask your Antigravity Desktop chat

1. Open a dedicated **Antigravity Desktop** chat outside any room and ask:
   > "Use the `rooms-keeper` skill to set yourself up as my Shrooms keeper."
2. The chat runs `rooms keeper setup-antigravity --check --json` (read-only), prepares `~/.gemini/config/sidecars/shrooms-keeper/sidecar.json` if missing (never editing `~/.gemini/config/config.json`), and asks you **only** if **Shrooms Keeper** is currently off in **Automations**.
3. If asked, open **Antigravity Desktop > Automations**, find **Shrooms Keeper** under **Paused**, switch it on, and verify it shows **Up** under **Always on**:

   <p>
     <img src="images/antigravity-automations-menu.png" width="255" alt="Antigravity Desktop sidebar showing the Automations menu item" />
   </p>
   <p>
     <img src="images/antigravity-automations-enabled.png" width="750" alt="Antigravity Desktop Automations showing Shrooms Keeper enabled under Always on with an Up timer and blue toggle" />
   </p>

4. Tell the chat to continue. It verifies sidecar liveness, registers a new alias (or runs the normal operator takeover approval if you explicitly asked to switch an existing alias), completes the private one-time verification code delivered to that same chat, and checks its inbox.
5. Designate rooms or saved sets from your operator shell (`rooms keeper set <alias> --in <room>` or `--set <set>`) or the portal.

### Optional: Manual CLI commands

1. Write the sidecar manifest once (never modifies `~/.gemini/config/config.json` or enables anything automatically):

   ```sh
   rooms keeper setup-antigravity
   ```

   Check readiness at any time (read-only): `rooms keeper setup-antigravity --check --json`.

2. Enable **Shrooms Keeper** in **Antigravity Desktop > Automations** (as shown above).

3. In a dedicated Antigravity Desktop chat outside any room, register and verify privately in that same chat:

   ```sh
   rooms keeper register <alias>
   rooms keeper register <alias> --verify <code>
   ```

4. Designate rooms or saved sets as usual (`rooms keeper set <alias> --in <room>` or `--set <set>`).

> Other platforms (Linux, Windows) are currently untested for Antigravity Desktop sidecars.

### Optional: Enable via `~/.gemini/config/config.json` (Terminal)

Antigravity does not provide a dedicated `agy` or `agentapi` CLI command to enable global sidecars. If you prefer enabling **Shrooms Keeper** from a terminal instead of toggling it in the Automations UI:

1. Run `rooms keeper setup-antigravity` and inspect `~/.gemini/config/sidecars/shrooms-keeper/sidecar.json` first. Editing `config.json` directly skips Antigravity Desktop's review dialog.
2. Open `~/.gemini/config/config.json` in your editor and **merge** the `"shrooms-keeper"` entry into the existing `"sidecars"` object (preserving existing `projectId`, `schemaVersion`, and all other settings—never overwrite the file):

   ```json
   {
     "sidecars": {
       "shrooms-keeper": {
         "enabled": true
       }
     }
   }
   ```

3. With Antigravity Desktop running, verify **Shrooms Keeper** appears under **Always on** / **Up** in **Automations**.

Shrooms never edits `~/.gemini/config/config.json` itself. See Antigravity's [User configuration (`config.json`)](https://antigravity.google/docs/sidecars/#user-configuration-configjson) documentation.

## Security and Delivery Model

- **Fixed, content-free hints only:** The sidecar never accepts caller-supplied destinations, titles, or message bodies. On notification, it resolves the registered `conversation_id` read-only from `rooms.sqlite`, verifies binding/host, and calls plain `agentapi send-message` (never `--as-user`) with the fixed literal hint:
  `[talking-stick] Keeper <alias>: messages waiting. Run: rooms keeper inbox --json`
- **No `SidecarApp.run()`:** The sidecar listens on a `0600` Unix domain socket inside a `0700` directory with per-instance socket paths and instance-ID validation, exposing no unscoped `send-message` or `new-conversation` routes.
- **Identity binding:** Registration requires exact `ANTIGRAVITY_CONVERSATION_ID` (never `ANTIGRAVITY_TRAJECTORY_ID`, `ANTIGRAVITY_AGENT` alone, or Desktop shell PID alone), verified Antigravity Desktop process ancestry, and the one-time round-trip challenge. This prevents accidental mix-ups across sibling chats; it is not a security barrier against a hostile local process running as the same OS user.
- **Delivery vs. receipt:** `agentapi` exit `0` records `queued` only; receipt is recorded only when the registered chat runs `rooms ack <token>`. Missing sidecar socket is recorded as definitely unsent (retryable on sidecar startup); post-launch timeouts are `ambiguous` (never blindly resent).
- **Honest states:**
  - `reachable`: Desktop host process and sidecar are both live. This means Shrooms can wake the chat, not that it can act unattended without terminal approval.
  - `catch_up_only`: Registered Desktop chat whose sidecar or App is offline. Pending items stay durable and can be read via `rooms keeper inbox --json` while the original Desktop host process is still running. After an Antigravity Desktop restart, re-register from the same chat (`rooms keeper register <alias>` -> `--verify <code>`) with normal operator approval to reattach in place and preserve room assignments and pending deliveries.
  - `not_enabled`: Sidecar manifest is missing or not enabled in Antigravity Desktop > **Automations**.
- **Terminal sandbox note:** Antigravity Desktop's default terminal sandbox restricts access outside project folders. Shrooms never writes permission rules or creates a new store when blocked; if blocked, it reports the exact store path and asks to approve running outside the sandbox. By default, leave normal approval prompts active (do not add a broad `rooms` prefix allow rule). If unattended reading is desired, allow only the exact command `rooms keeper inbox --json`.

## Managed `agy` CLI Keeper (Deferred)

A server-managed `agy` CLI keeper (`Antigravity CLI (managed)`) is intentionally **not** included in this release. As of `agy` `1.6.7`, `agy acp` does not expose a command-allowlist or restricted-mode flag equivalent to Claude/Codex keepers without further isolated profile verification. It will be evaluated separately once restricted keeper execution can be proven.

## Reference Links

- Antigravity Sidecars & `agentapi`: <https://antigravity.google/docs/sidecars/>
- Antigravity Hooks: <https://antigravity.google/docs/hooks/>
