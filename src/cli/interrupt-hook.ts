import { consumeHookInterrupt, hasHookInterrupt, pruneExpiredHookInterrupts, takeMessageFlag, type HookInterruptHarness } from "../interrupt-flags.js";
import type { ProcessInspector } from "../process-utils.js";
import type { TalkingStickService } from "../service.js";

export interface InterruptHookOptions {
  stdin?: string;
  dataDir?: string;
  stdout?: (text: string) => void;
  service?: TalkingStickService;
  inspector?: ProcessInspector;
  parentPid?: number;
}

const STOP_REASON = "Interrupted by the operator from tt chat.";

// Claude Code runs this before and after every tool call. A pending flag for
// this exact session stops the turn with `continue: false`: no prompt reaches
// the model, so the interrupt costs no tokens. Before a tool runs, the call is
// also denied so the interrupted tool never starts. A turn boundary discards a
// flag that arrived too late to stop anything. Fail open on every error.
//
// After a tool call it also shows a supervised worker the room messages its
// server cannot write until the turn ends.
export async function runInterruptHookCommand(harness: string | undefined, options: InterruptHookOptions = {}): Promise<void> {
  try {
    if (harness !== "claude") return;
    let raw = options.stdin;
    if (raw === undefined) {
      raw = "";
      for await (const chunk of process.stdin) raw += chunk;
    }
    const input = JSON.parse(raw) as Record<string, unknown>;
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    const event = typeof input.hook_event_name === "string" ? input.hook_event_name : "";
    const sessionId = typeof input.session_id === "string" ? input.session_id.trim() : "";
    if (!sessionId) return;
    const write = options.stdout ?? ((text: string) => process.stdout.write(text));
    const target: HookInterruptHarness = harness;
    pruneExpiredHookInterrupts(options.dataDir);
    if (event === "Stop" || event === "UserPromptSubmit") {
      consumeHookInterrupt(target, sessionId, options.dataDir);
      takeMessageFlag(target, sessionId, options.dataDir);
      return;
    }
    if (event !== "PreToolUse" && event !== "PostToolUse") return;
    // A subagent shares its parent's session id. Stop the subagent but leave
    // the flag, so the parent's next tool call ends the whole turn.
    const subagent = Boolean(input.agent_id || input.agent_type);
    const pending = subagent
      ? hasHookInterrupt(target, sessionId, options.dataDir)
      : consumeHookInterrupt(target, sessionId, options.dataDir);
    if (!pending) {
      // A message belongs to the worker's own conversation, not to a subagent.
      if (event !== "PostToolUse" || subagent || !takeMessageFlag(target, sessionId, options.dataDir)) return;
      // Only a waiting message needs the room store. Everything above must stay cheap to load.
      const { waitingMessages } = await import("./waiting-messages.js");
      const text = waitingMessages(sessionId, typeof input.cwd === "string" ? input.cwd : process.cwd(), options);
      if (text) write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } }) + "\n");
      return;
    }
    write(JSON.stringify({
      continue: false,
      stopReason: STOP_REASON,
      ...(event === "PreToolUse" ? {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: STOP_REASON
        }
      } : {})
    }) + "\n");
  } catch {
    // An interrupt hook must never break a tool call.
  }
}
