import type { TurnActivity, TurnPhase } from "./adapter.js";

// Native ids are only used to track parallel work within the current turn.
const MAX_ACTIVE_ITEMS = 256;

export class TurnObservation {
  nativeId: string | null = null;
  readonly tools = new Map<string, { startedAt: string; label?: string }>();
  private readonly permissions = new Set<string>();

  constructor(readonly startedAt: string) {}

  get phase(): TurnPhase {
    return this.permissions.size ? "permission" : this.tools.size ? "tool" : "model";
  }

  get toolStartedAt(): string | null {
    return this.tools.values().next().value?.startedAt ?? null;
  }

  hasPermission(id: string): boolean {
    return this.permissions.has(id.slice(0, 512));
  }

  activity(kind: TurnActivity, id = "", at = this.startedAt, label?: string): void {
    const key = id.slice(0, 512);
    switch (kind) {
      case "tool_started":
      case "tool_output":
        if (!key) break;
        const active = this.tools.get(key);
        if (active) {
          if (label && !active.label) active.label = label;
        } else if (this.tools.size < MAX_ACTIVE_ITEMS) this.tools.set(key, { startedAt: at, label });
        break;
      case "tool_ended":
        this.tools.delete(key);
        break;
      case "permission_requested":
        if (this.permissions.size < MAX_ACTIVE_ITEMS) this.permissions.add(key);
        break;
      case "permission_resolved":
        this.permissions.delete(key);
        break;
    }
  }
}
