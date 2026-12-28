import { resolveDatabasePath } from "../db.js";
import { findHarnessRootInAncestry } from "../identity.js";
import { consumeHookInterrupt, hasHookInterrupt, pruneExpiredHookInterrupts, takeMessageFlag, type HookInterruptHarness } from "../interrupt-flags.js";
import { createSystemProcessInspector, type ProcessInspector } from "../process-utils.js";
import { TalkingStickService } from "../service.js";
import { openSqlite, type SqliteDatabase } from "../sqlite.js";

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

function waitingMessages(sessionId: string, cwd: string, options: InterruptHookOptions): string | null {
  let db: SqliteDatabase | undefined;
  try {
    const inspector = options.inspector ?? createSystemProcessInspector();
    const parent = options.parentPid ?? process.ppid;
    const root = findHarnessRootInAncestry("claude", parent, inspector.inspect(parent), inspector, 20, true);
    if (!root?.startTime) return null;
    if (!options.service) {
      db = openSqlite(resolveDatabasePath(), { fileMustExist: true, timeout: 1_000 });
      db.pragma("foreign_keys = ON");
    }
    return (options.service ?? new TalkingStickService({ db })).prepareHarnessHookDelivery({ harness: "claude", context_path: cwd,
      mid_turn: true, harness_session_id: `harness:${sessionId}`, pid: root.pid, processStartedAt: root.startTime });
  } finally {
    try { db?.close(); } catch { /* the message is still queued */ }
  }
}
