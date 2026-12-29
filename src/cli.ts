#!/usr/bin/env node
// The program behind `tt` and `rooms`. It only chooses what to load: Claude Code
// runs the interrupt hook around tool calls while any flag is pending, and that
// must not wait for the whole CLI. Import cli-main.ts to use the CLI as a module.
const args = process.argv.slice(2);
if (args[0] === "interrupt-hook" && args.length === 2 && !args[1]!.startsWith("-")) {
  const { runInterruptHookCommand } = await import("./cli/interrupt-hook.js");
  await runInterruptHookCommand(args[1]);
} else {
  const { runCliMain } = await import("./cli-main.js");
  await runCliMain();
}

export {};
