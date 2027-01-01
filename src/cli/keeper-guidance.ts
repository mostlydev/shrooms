import type { KeeperTransport } from "../types.js";

export function codexRecovery(alias: string): string {
  return `Resume the same Codex thread and run rooms keeper register ${alias} with operator approval. Then check rooms keeper inbox --json for items and delivery gaps.`;
}

export function antigravityRecovery(alias: string, deliveryState?: "reachable" | "catch_up_only" | "not_enabled"): string {
  if (deliveryState === "not_enabled") {
    return `Antigravity Desktop sidecar is not enabled. Run rooms keeper setup-antigravity and enable Shrooms Keeper in Antigravity Desktop > Automations, or check rooms keeper inbox --json for catch-up.`;
  }
  return `Antigravity Desktop is catch-up only while the sidecar or app is offline. Check rooms keeper inbox --json in the registered chat, or re-verify with rooms keeper register ${alias} after restarting Antigravity Desktop.`;
}

export function staleKeeperHint(keeper: { alias: string; transport: KeeperTransport; delivery_state?: "reachable" | "catch_up_only" | "not_enabled" }): string {
  const { alias, transport } = keeper;
  if (transport === "server_codex") {
    return `  stale: check rooms keeper list and resume with rooms keeper restart ${alias}`;
  }
  if (transport === "codex_queue") {
    return `  ${codexRecovery(alias)} To retire the inbox, run rooms keeper unregister ${alias} from the operator shell.`;
  }
  if (transport === "antigravity_app") {
    return `  ${antigravityRecovery(alias, keeper.delivery_state)} To retire the inbox, run rooms keeper unregister ${alias} from the operator shell.`;
  }
  return transport === "claude_inbox"
    ? `  reattach: resume the session and run rooms keeper register ${alias} (or remove with rooms keeper unregister ${alias})`
    : `  stale: remove with rooms keeper unregister ${alias}, or run rooms keeper register ${alias} from the new session`;
}
