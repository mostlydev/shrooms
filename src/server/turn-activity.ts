import type { TurnActivity, TurnPhase } from "./adapter.js";

// Native ids are only used to track parallel work within the current turn.
const MAX_ACTIVE_ITEMS = 256;

export class TurnObservation {
  nativeId: string | null = null;
  private readonly tools = new Set<string>();
  private readonly permissions = new Set<string>();

  constructor(readonly startedAt: string) {}

  get phase(): TurnPhase {
    return this.permissions.size ? "permission" : this.tools.size ? "tool" : "model";
  }

  activity(kind: TurnActivity, id = ""): void {
    const key = id.slice(0, 512);
    switch (kind) {
      case "tool_started":
      case "tool_output":
        if (this.tools.size < MAX_ACTIVE_ITEMS) this.tools.add(key);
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
