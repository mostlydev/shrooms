# Make agents skip permission prompts by default

Room agents run unattended. A permission prompt stops the agent until a person answers it:

- In a pane, the agent waits in that pane, and the room waits with it, until someone looks and
  answers.
- In a headless worker nobody can answer at all.

So for work in rooms, skipping permission prompts is the working mode, not an extra.

What shrooms already does:

- **Headless workers** (`rooms up --headless`, `rooms server add`) skip prompts unless you pass
  `--restricted`. Nothing on this page is needed for them.
- **Pane agents** (`rooms up` in Herdr or tmux, or a harness you start yourself) use that
  harness's own defaults. To make them skip prompts, change the harness's user-level setting
  below.

A user-level setting applies to **every** session of that harness on your account, in every
folder, not only to rooms. An agent that skips prompts can run any command and edit any file your
account can. Each harness still honours its own deny rules, and an administrator's managed policy
can forbid the setting.

The settings were checked against the versions named below. Where a point could not be confirmed
without starting a session, it says so.

## Automatic workspace trust for pane launches

Before opening panes, `rooms up` (pane mode), `rooms move` (when relaunching panes), and
`rooms invite --pane` mark the exact canonical folder (`realpath`) trusted in each launched
harness's user config by default, with no extra flag. Headless workers do not hit folder-trust
prompts and are not affected.

- **Exact scope:** only the launched folder's canonical path is added, and only for the harnesses
  being launched. Parent directories, the home directory, and filesystem roots are never marked.
- **Explicit distrust is preserved:** if a config already records an explicit untrusted/declined
  decision (`hasTrustDialogAccepted: false`, `trust_level = "untrusted"`, or `trusted = false`),
  shrooms leaves it untouched and reports it. Symlinked config files and unsupported inline-table
  TOML forms that would conflict are also refused without modifying the file.
- **Preview (`--print`):** lists each harness config file and what would be marked without
  writing anything to disk.
- **Concurrent-write limits:** each edit takes an advisory sibling lock, checks file `stat`
  before atomic `rename` (retrying up to 3 times if the file changes), leaves no lingering backup
  copies on disk, and verifies after rename that the trust key is present and pre-existing
  top-level keys did not regress. That protects readers from torn files and shrinks the race
  window, but cannot eliminate races with an external writer (such as a live Claude Code session
  rewriting `~/.claude.json`) that ignores advisory locks.

Where each harness stores folder trust and how to undo it:

- **Claude Code** (`~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` when set):
  sets `projects["<realpath>"].hasTrustDialogAccepted = true`.
  Undo: remove `hasTrustDialogAccepted` (or the whole empty project entry) from `projects["<realpath>"]`.
  [Claude Code security](https://code.claude.com/docs/en/security#additional-safeguards)
- **Codex** (`${CODEX_HOME:-~/.codex}/config.toml`):
  adds `trust_level = "trusted"` under `[projects."<realpath>"]` (preserving comments and formatting).
  Undo: remove `trust_level` (or the empty `[projects."<realpath>"]` section) from `config.toml`.
  [Codex configuration reference](https://developers.openai.com/codex/config-reference/)
- **Grok** (`${GROK_HOME:-~/.grok}/trusted_folders.toml`):
  adds `trusted = true` and `decided_at = <unix-epoch-seconds>` under `[folders."<realpath>"]`
  (preserving comments and formatting; verified against `grok inspect` in an isolated `GROK_HOME`).
  Undo: remove the `[folders."<realpath>"]` section from `trusted_folders.toml`.
  [Grok hooks and folder trust](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md)
- **Antigravity CLI** (`~/.gemini/antigravity-cli/settings.json`):
  appends `"<realpath>"` to `trustedWorkspaces`.
  Undo: remove `"<realpath>"` from `trustedWorkspaces`.
  [Antigravity CLI settings](https://antigravity.google/docs/cli-reference)
- **OpenCode**:
  no folder-trust store was found on OpenCode 1.3.3; OpenCode 2.4.1 / v2 folder-trust behavior is
  unverified until tested against an installed v2 binary. Nothing is written for OpenCode.
  [OpenCode CLI guide](https://opencode.ai/docs/cli/)

If a pane agent still misses its join window (for example after an explicit untrusted setting was
preserved or a config write failed), inspect the named pane and answer any trust prompt there.

## Claude Code

Checked against Claude Code 2.1.332 and its settings and permission-modes documentation.

Add to `~/.claude/settings.json`:

```json
{
  "permissions": {
    "defaultMode": "bypassPermissions"
  },
  "skipDangerousModePermissionPrompt": true
}
```

- `permissions.defaultMode` is the persistent form of `--dangerously-skip-permissions`. It only
  takes effect from the user file, not from a project's `.claude/settings.json`.
- `skipDangerousModePermissionPrompt` skips the one-time warning the first interactive session
  would otherwise show. Leave it out to see and accept that warning yourself.
- It is refused when running as root or under `sudo`, and a managed
  `permissions.disableBypassPermissionsMode` turns it off.
- Rules marked `ask` or `deny` still apply.

Undo: remove `permissions.defaultMode`, or set it to `"default"`.

## Codex

Checked against Codex CLI 0.172.0, its configuration reference and its source.

Add at the top of `~/.codex/config.toml`, above any `[table]` header:

```toml
approval_policy = "never"
sandbox_mode = "danger-full-access"
```

- Together these are what `--dangerously-bypass-approvals-and-sandbox` sets, for both the
  interactive session and `codex exec`.
- Two differences from the flag: `codex exec` outside a git repository still needs
  `--skip-git-repo-check`, and a profile, a trusted project's `.codex/config.toml` or a managed
  requirements file can override the keys.
- A folder Codex has not seen before still shows its trust screen once.

Undo: delete the two lines, or set `approval_policy = "on-request"` and
`sandbox_mode = "workspace-write"`.

## Grok

Checked against Grok 1.0.92 and the user guide it installs in `~/.grok/docs/user-guide/`.

In `~/.grok/config.toml`, under the existing `[ui]` table (add the table if there is none; TOML
does not allow it twice):

```toml
[ui]
permission_mode = "always-approve"
```

- This is the mode `--permission-mode bypassPermissions` and `--always-approve` select.
- It covers the interactive session. Whether `grok -p` and `grok agent` read it was not
  confirmed, so keep `--always-approve` on those.
- A project's `.grok/config.toml` cannot set it, and a `requirements.toml` with
  `disable_bypass_permissions_mode = true` turns it off.
- Deny rules and hooks still apply.

Undo: delete the line, or set it to `"auto"` (the default) or `"ask"`.

## Antigravity

Checked against agy 1.5.19, its CLI reference and its published settings schema.

Add to `~/.gemini/antigravity-cli/settings.json`, or choose it under **Tool Permission** in
`/config`:

```json
{
  "toolPermission": "always-proceed"
}
```

- This is the value `--dangerously-skip-permissions` applies. It covers commands, web requests and
  MCP tools.
- File edits follow `agentMode`. Where the default `auto` mode is not available, also set
  `"agentMode": "accept-edits"`.
- Plan and artifact reviews are separate: set `"artifactReviewPolicy": "always-proceed"` to skip
  those too.
- Files outside the workspace stay off limits unless `"allowNonWorkspaceAccess": true`.
- `ask` and `deny` rules under `permissions` still win, and an administrator's policy can
  override the setting.
- Whether `agy acp` reads it was not confirmed. If an editor integration still prompts, add
  `--dangerously-skip-permissions` to its arguments.

Undo: remove `toolPermission`, or set it to `"request-review"` (the default).

## OpenCode

Checked against OpenCode 2.4.1, its CLI configuration page and its published schemas. None of this
was run.

For the interactive session, create `~/.config/opencode/cli.json`:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "session": {
    "permissions": "autoaccept"
  }
}
```

- This is the mode `--auto` forces. You can also switch it in the settings menu under Session,
  Permissions.
- OpenCode already allows most tools without it. The setting accepts what would otherwise ask,
  such as reading `.env` files. Deny rules still block.
- It does not cover `opencode run`, which reads only the flag. Pass `--auto` there.

Undo: remove `session.permissions`, or set it to `"prompt"` (the default).

## Restricted headless workers

`--restricted` starts a headless worker under its harness's own rules instead. It does not make
the worker stop and ask. The server answers every permission request itself, at once, with a
refusal, and the worker carries on without that action:

> Restricted: anything this harness would ask about is refused, not prompted. It can only do what
> its own settings already allow.

Use it when you have set up that harness's allow rules on purpose. `rooms server status` counts
what each worker was refused, and `rooms server approvals` lists the requests. See
[Permission requests](server.md#permission-requests).
