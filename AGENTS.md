# Shrooms

Merge passing PRs immediately. Keep clean fixes moving while conflicts are resolved. Test the integrated batch once for release. Ship and deploy when asked without another sign-off.

- Work in an isolated branch or worktree. Before changing the shared checkout, verify `your_turn` and a live guardian. Preserve unrelated work.
- Use Node 22 or newer. Run `npm run build` before testing the installed CLI, which uses `dist/cli.js`. Use finite test timeouts and a scratch home and room store for install or trust tests.
- Keep coordination changes visible and usable in `tt chat`. Keep a blank terminal row between menus or completions and the chat stream.
- When testing terminal behavior that a fixture cannot prove, use `scripts/try-pr <PR>@<SHA> <scenario>`. Report what the actual terminal or harness did.
- For deployment, build the tested commit, restart once, and verify portal and worker recovery. Keep intentionally stopped workers stopped. See the [release skill](.agents/skills/shrooms-release/SKILL.md).
