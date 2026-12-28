import type { ProcessInspector } from "../../process-utils.js";
import type { Harness, HarnessAdapter } from "../adapter.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { AntigravityAdapter } from "./antigravity.js";
import { GrokAdapter } from "./grok.js";
import { OpencodeAdapter } from "./opencode.js";

export interface BuiltinAdaptersOptions {
  /** Shared process inspector (e.g. the daemon's async tick snapshot) so handle.probe() avoids sync ps. */
  processInspector?: ProcessInspector;
}

// A harness with no adapter is held start_failed.
export function builtinAdapters(options: BuiltinAdaptersOptions = {}): Partial<Record<Harness, HarnessAdapter>> {
  const shared = options.processInspector ? { processInspector: options.processInspector } : {};
  return {
    claude: new ClaudeAdapter(shared),
    codex: new CodexAdapter(shared),
    grok: new GrokAdapter(shared),
    antigravity: new AntigravityAdapter(shared),
    opencode: new OpencodeAdapter(shared)
  };
}
