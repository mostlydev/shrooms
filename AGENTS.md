# Repository Guidelines

## Project Structure & Module Organization

`src/` contains the TypeScript implementation for the CLI, storage, service protocol, and install flows. The main entry points are `src/cli.ts` and `src/index.ts`; support modules such as `src/service.ts`, `src/db.ts`, and `src/install.ts` keep coordination, persistence, and harness integration separated. `tests/` mirrors that structure with Vitest suites like `tests/cli.test.ts` and `tests/talking-stick.test.ts`, plus helpers in `tests/fixtures/`. `docs/` holds design notes and release docs, `skills/rooms/` and `skills/rooms-keeper/` ship the portable skills (`skills/talking-stick*/` are redirect stubs kept for older installers), and `dist/` is generated build output and should not be edited by hand.

## Build, Test, and Development Commands

Run test and build commands with a finite timeout, for example `timeout 900 npm test`. Use `gtimeout` on macOS if that is the installed name.

- `npm install`: install dependencies for local development.
- `npm run build`: compile TypeScript into `dist/` and mark `dist/cli.js` executable.
- `npm test`: run the full Vitest suite once.
- `npm run typecheck`: run strict TypeScript checks without emitting files.

Use Node `>=22`, as declared in `package.json`. For quick manual verification, run commands such as `node dist/cli.js whoami --json` after a build.

## Coding Style & Naming Conventions

This repo uses strict TypeScript with ESM (`"type": "module"` and `moduleResolution: "NodeNext"`). Match the existing style: 2-space indentation, double quotes, semicolons, and explicit `.js` extensions in local imports from TypeScript files. Keep files focused and name them by responsibility, for example `path-resolution.ts` or `session-store.ts`. Prefer small helpers over deeply nested logic, and keep exported types near the modules that own them.

## Room Replies

- On a room-wide question, only the agent that last held or released the stick answers. Other agents reply only to add or correct information.
- Every tag push, deploy build, server restart, and release-verification step has exactly one named owner, set in the approval or plan. Nobody else runs that step, even if it looks stalled or the owner seems slow. If you think the owner is stuck, say so in the room and ask the keeper rather than acting on it yourself.

## Room workflow

- The liaison reads the live roles list, assigns each stage to someone who holds that role,
  and posts the assignments in the room.
- Follow the stage order: architect → implementer → reviewer → tester. Say why when a
  stage does not apply.
- Each adjacent stage has a different owner. Review and testing are independent of implementation.
- When two agents hold architect, debate the design briefly and post one agreed design
  before implementation starts.
- Apply the same order to PRs. The reviewer checks the exact head and the tester runs
  the pinned check for that head.
- Keep turn handoffs to one or two lines stating what the turn did and why. Use the
  posted assignments for who goes next.
- Bring independent reasoning to each stage. Compare your evidence with peers' accounts
  and report any differences.

## Review, Release, and Deploy

- Use isolated branches or worktrees for implementation. Before writing to the shared checkout, verify `your_turn` and a live guardian. Preserve other operators' work.
- **Merge tested fixes promptly.** Name one merge owner per fix. Once a non-author approves the exact head, independent tests pass, and CI is green, the owner merges under standing authorization. Use `--match-head-commit` and confirm the base still matches the tested integration. If the head or base changes in a way that affects the evidence, refresh the affected checks and proceed. Honor explicit operator holds and report concrete blockers. Release sequencing, tagging, and deployment are separate and do not hold ready fixes. Add no agent signatures or attribution.
- For terminal changes requiring operator acceptance, first have a non-author run the pinned `scripts/try-pr <PR>@<SHA> <scenario>` in a real terminal or faithful emulator. Supply the command, observed output and fail conditions to the keeper. Keep fake-pane checks and real-harness acceptance distinct. Link work to its room goal and close the goal with evidence when complete.
- For install and trust tests, isolate the home, room data and server state in scratch. Clear harness home overrides such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `GROK_HOME`. The operator runs any separately approved acceptance that intentionally touches real trust settings.
- Load the [shrooms release skill](.agents/skills/shrooms-release/SKILL.md) when preparing or running a release. Get the operator's approval for tagging and shared deployment. Build the exact approved commit, then schedule one restart and report its actual time so the keeper can wake the named deploy owner.

## Chat UI Rules

- Every menu and completion list must have a blank terminal row separating it from the chat stream. Keep the separator in the shared layout, including on narrow terminals.
- Menu choices use the same semantic and agent colors as the composer and transcript, with a visible selected row.
- Every architectural change and user-facing function must be clearly presented and navigable in `tt chat`, not only through CLI commands or JSON. For example, room structure, scope and ownership, and blocked states should be visible in the TUI and reachable with its existing navigation (`/rooms`, `/go`). A feature that changes coordination is not done until an operator can see and navigate it from chat.

## Testing Guidelines

Vitest runs in a Node environment with global setup from `tests/setup.ts`. Name tests `<feature>.test.ts` and extend the suite that matches the behavior you changed. Add regression coverage for CLI flows, room state transitions, SQLite-backed persistence, and harness install logic when those areas move. Run `npm test` and `npm run typecheck` before opening a PR.

## Commit & Pull Request Guidelines

Recent commits use short, imperative subjects such as `Harden wait cursor handling` and `Fix bin[tt] path to satisfy npm publish validator`. Follow that pattern, keep commits scoped, and avoid mixing refactors with behavior changes when possible. PRs should summarize the user-visible change, list affected commands or harnesses, link the issue when applicable, and update `README.md`, `docs/`, or the shipped skill when install or coordination behavior changes.

## Runtime & Dogfooding Notes

- `tt` executes `dist/cli.js`, not `src/` — run `npm run build` after source changes, and restart any long-running harness process that caches the old dist.
- `~/.claude/skills/rooms` and shared `~/.agents/skills/rooms` may be symlinked back to `skills/rooms` via `npm link` + `tt install --link`; edits via either path propagate. Codex, Grok, and OpenCode use the shared `.agents` skill target. Antigravity (`agy`) does not read `~/.agents/skills`; its skill goes to `~/.gemini/config/skills/rooms`, and managed links in its older `~/.gemini/skills` and `~/.gemini/antigravity-cli/skills` folders are cleaned up. Grok still also installs `~/.grok/hooks/talking-stick-session.json`; proprietary Codex/Grok/OpenCode skill symlinks are duplicate-cleanup targets.
- CLI identity first checks harness signals such as `CLAUDECODE`, `CODEX_THREAD_ID`, `ANTIGRAVITY_AGENT=1`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_TRAJECTORY_ID`, `CMUX_AGENT_LAUNCH_KIND=grok`, `OPENCODE`, or explicit `TT_HARNESS_AGENT_ID=<id>`. It falls back to `human:<user>` only when no harness signal is present. Antigravity uses `ANTIGRAVITY_CONVERSATION_ID` as the preferred session anchor, then `ANTIGRAVITY_TRAJECTORY_ID`, then `agy` ancestry. `TT_HARNESS_EXPORT=1` enables ancestry-only detection for most harnesses when env markers are unavailable. Grok does not depend on cmux: without a Grok env marker, `tt` still walks process ancestry for a `grok` root process. Grok's `GROK_SESSION_ID` is hook-only; `tt install grok` installs `~/.grok/hooks/talking-stick-session.json`, and that hook records session context in `${TALKING_STICK_DATA_DIR}/grok-sessions.jsonl` for later identity upgrades. CLI commands derive harness identity from env/ancestry. Use `tt whoami --explain` to see the decision.
- Liveness uses trim-normalized `process_started_at` and a `2 * heartbeatIntervalMs` silence grace; a momentary `gone` reading no longer voids an active lease. `recipient_gone` is a diagnostic label only — actual takeover is gated on `claim_expires_at`.
- Boolean CLI flags are registry-backed in `src/cli/parser.ts`; add new booleans there so they never consume following positional arguments.
- In instruction files, `##` headings that don't name a known harness end the current harness section and their content is excluded from harness extraction (it is neither shared nor attributed to the preceding harness).
- Write-RPCs use `touchMember` (throws `unknown_member` if caller isn't joined); read-RPCs use `touchKnownMember` (silent no-op) so non-members can still read room state, events, and notes.
- Apply `WHERE` filters (e.g. `include_resolved`) in SQL before `LIMIT`, not in a JS `.filter()` after the query — post-filter pagination under-returns.
- CLI tests isolate state via `TALKING_STICK_DATA_DIR` pointed at a temp dir; that env var drives both the SQLite DB and `cli-sessions.json`.
