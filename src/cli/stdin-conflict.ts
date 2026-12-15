import { hasOption, type ParsedCommand } from "./parser.js";

const RECIPIENT_HINT =
  "For several recipients, join them with commas in one argument (for example tt msg send codex,grok --stdin).";
const HANDOFF_COMMANDS = new Set(["release", "pass", "assign"]);

/**
 * Positional words a command would take as its body, by the same slots its handler uses.
 * Path, target, recipient and id slots are excluded, so they stay valid next to --stdin.
 */
function bodyWords(command: string, positionals: readonly string[]): readonly string[] {
  const [action, ...args] = positionals;
  switch (command) {
    case "msg":
      if (action === "send") return args.slice(1);
      if (action === "reply") return args.slice(1);
      return [];
    case "notes":
      return action === "add" ? args : [];
    case "handoff":
      return action === "add" ? args : [];
    case "room":
      return action === "ask" || action === "send" ? args.slice(1) : [];
    case "goal":
      if (action === "add") return args;
      if (action === "edit") return args.slice(1);
      if (action === "close") return args.slice(2);
      return [];
    case "blocker":
      if (action === "add") return args;
      if (action === "wait" || action === "withdraw") return args.slice(1);
      return [];
    default:
      return [];
  }
}

/**
 * Text on the command line and --stdin both claim to be the body; taking either one silently
 * drops the other. Runs in runCli before startup maintenance, runtime creation, room lookup
 * or any stdin read, so a refused command reads and writes nothing.
 */
export function stdinConflictError(command: string, parsed: ParsedCommand): Error | undefined {
  if (!hasOption(parsed, "stdin")) return undefined;
  if (HANDOFF_COMMANDS.has(command) && (hasOption(parsed, "status") || hasOption(parsed, "next-action"))) {
    return new Error("Cannot pass both --status/--next-action and --stdin. Put the whole handoff in the stdin JSON.");
  }
  const positionals = command === "msg" && parsed.positionals[0] === "send" && hasOption(parsed, "room")
    ? ["send", "room", ...parsed.positionals.slice(1)]
    : parsed.positionals;
  if (bodyWords(command, positionals).length === 0) return undefined;
  const hint = command === "msg" && parsed.positionals[0] === "send" ? ` ${RECIPIENT_HINT}` : "";
  return new Error(`Cannot pass both positional text and --stdin.${hint}`);
}
