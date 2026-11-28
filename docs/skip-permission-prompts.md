# Make agents skip permission prompts by default

Room agents run unattended. A permission prompt stops the agent until a person answers it:

- In a pane, the agent waits in that pane, and the room waits with it, until someone looks and
  answers.
- In a headless worker nobody can answer at all.

So for work in rooms, skipping permission prompts is the working mode, not an extra.

What shrooms already does:

- **Headless workers** (`rooms up --headless`, `rooms supervisor add`) skip prompts unless you pass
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

## Workspace trust when moving a pane room

A harness may ask once for workspace trust at the new path, even when the old
checkout was trusted. When a pane agent misses its join window after
`rooms move`, the command gives its harness and pane ID. Inspect that pane,
answer any trust prompt for the new checkout, and run the same move command
after the agent joins. The operator grants trust in the harness.

- **Claude Code** asks on first interactive use of an untrusted folder. Open
  Claude Code in the destination ahead of time and answer the prompt yourself.
  [Claude Code security](https://code.claude.com/docs/en/security#additional-safeguards)
- **Codex** can ask in a new project or worktree. To mark a specific path
  trusted beforehand, the user config `~/.codex/config.toml` supports
  `[projects."/absolute/path/to/checkout"]` with `trust_level = "trusted"`.
  [Codex configuration reference](https://developers.openai.com/codex/config-reference/)
- **Grok** can ask when an untrusted folder has project configuration such as
  hooks or project rules. Run `grok --trust` from the destination to grant
  trust for that folder ahead of time.
  [Grok hooks and folder trust](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md)
- **Antigravity CLI** can ask to trust a workspace. Open `agy` in the
  destination and answer the prompt. The CLI records that choice in
  `trustedWorkspaces`.
  [Antigravity CLI settings](https://antigravity.google/docs/cli-reference)
- **OpenCode** has no first-folder startup trust prompt documented in its CLI
  guide. Investigate its pane output if enrollment times out.
  [OpenCode CLI guide](https://opencode.ai/docs/cli/)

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
the worker stop and ask. The supervisor answers every permission request itself, at once, with a
refusal, and the worker carries on without that action:

> Restricted: anything this harness would ask about is refused, not prompted. It can only do what
> its own settings already allow.

Use it when you have set up that harness's allow rules on purpose. `rooms supervisor status` counts
what each worker was refused, and `rooms supervisor approvals` lists the requests. See
[Permission requests](supervisor.md#permission-requests).
