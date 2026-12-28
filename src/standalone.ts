// Entry of the compiled standalone binary (bun build --compile). The mode is
// marked before the CLI module loads.
import { markStandalone } from "./standalone-mode.js";

markStandalone();
// A shell prompt evaluates only the prompt's modules.
const args = process.argv.slice(2);
if (args[0] === "prompt" && !args.includes("--help") && !args.includes("-h")) {
  const { runPromptCommand } = await import("./prompt/main.js");
  process.exitCode = runPromptCommand(args.slice(1));
} else if (args[0] === "interrupt-hook" && args.length === 2 && !args[1]!.startsWith("-")) {
  const { runInterruptHookCommand } = await import("./cli/interrupt-hook.js");
  await runInterruptHookCommand(args[1]);
} else {
  const { runCliMain } = await import("./cli-main.js");
  await runCliMain();
}
