import type { KeeperTransport } from "../types.js";

export function codexRecovery(alias: string): string {
  return `Resume the same Codex thread and run rooms keeper register ${alias} with operator approval. Then check rooms keeper inbox --json for items and delivery gaps.`;
}

export function staleKeeperHint(keeper: { alias: string; transport: KeeperTransport }): string {
  const { alias, transport } = keeper;
  if (transport === "server_codex") {
    return `  stale: check rooms keeper list and resume with rooms keeper restart ${alias}`;
  }
  if (transport === "codex_queue") {
    return `  ${codexRecovery(alias)} To retire the inbox, run rooms keeper unregister ${alias} from the operator shell.`;
  }
  return transport === "claude_inbox"
    ? `  reattach: resume the session and run rooms keeper register ${alias} (or remove with rooms keeper unregister ${alias})`
    : `  stale: remove with rooms keeper unregister ${alias}, or run rooms keeper register ${alias} from the new session`;
}
