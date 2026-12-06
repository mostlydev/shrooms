import type { TurnActivity, TurnPhase } from "./adapter.js";

// Native ids are only used to track parallel work within the current turn.
const MAX_ACTIVE_ITEMS = 256;
// Ended tool ids stay tombstoned for the rest of the turn so late progress
// heartbeats cannot re-open a completed tool and pin tool_started_at.
const MAX_ENDED_TOOLS = 1024;

export interface ActiveTool {
  id: string;
  startedAt: string;
  label?: string;
}

export class TurnObservation {
  nativeId: string | null = null;
  lastProgressAt: string;
  readonly tools = new Map<string, { startedAt: string; label?: string }>();
  private readonly endedTools = new Set<string>();
  private readonly permissions = new Set<string>();

  constructor(readonly startedAt: string) {
    this.lastProgressAt = startedAt;
  }

  get phase(): TurnPhase {
    return this.permissions.size ? "permission" : this.tools.size ? "tool" : "model";
  }

  get oldestTool(): ActiveTool | null {
    const first = this.tools.entries().next().value as [string, { startedAt: string; label?: string }] | undefined;
    return first ? { id: first[0], startedAt: first[1].startedAt, label: first[1].label } : null;
  }

  get toolStartedAt(): string | null {
    return this.oldestTool?.startedAt ?? null;
  }

  hasPermission(id: string): boolean {
    return this.permissions.has(id.slice(0, 512));
  }

  markProgress(at: string): void {
    const next = Date.parse(at);
    if (Number.isNaN(next)) return;
    const prev = Date.parse(this.lastProgressAt);
    if (Number.isNaN(prev) || next >= prev) this.lastProgressAt = at;
  }

  activity(kind: TurnActivity, id = "", at = this.startedAt, label?: string, hasContent = false): void {
    const key = id.slice(0, 512);
    switch (kind) {
      case "tool_started": {
        if (!key || this.endedTools.has(key)) break;
        const active = this.tools.get(key);
        if (active) {
          // A duplicate start for an already-open tool fills a missing label
          // without counting as fresh progress.
          if (label && !active.label) active.label = label;
        } else {
          if (this.tools.size < MAX_ACTIVE_ITEMS) this.tools.set(key, { startedAt: at, label });
          this.markProgress(at);
        }
        break;
      }
      case "tool_output": {
        if (!key || this.endedTools.has(key)) break;
        const active = this.tools.get(key);
        // Untracked tool_output events (such as late or unknown Claude tool_progress
        // heartbeats) never open phantom tools or advance the attention silence clock.
        if (!active) break;
        if (label && !active.label) active.label = label;
        // Content-free tool_output ticks are elapsed-time heartbeats: they refresh
        // process liveness without resetting the silence clock used for attention.
        if (hasContent) this.markProgress(at);
        break;
      }
      case "tool_ended":
        if (!key || this.endedTools.has(key)) break;
        this.tools.delete(key);
        if (this.endedTools.size >= MAX_ENDED_TOOLS) {
          const oldest = this.endedTools.values().next().value;
          if (oldest !== undefined) this.endedTools.delete(oldest);
        }
        this.endedTools.add(key);
        this.markProgress(at);
        break;
      case "permission_requested":
        if (this.permissions.size < MAX_ACTIVE_ITEMS) this.permissions.add(key);
        this.markProgress(at);
        break;
      case "permission_resolved":
        this.permissions.delete(key);
        this.markProgress(at);
        break;
      case "text":
      case "thought":
      case "plan":
        this.markProgress(at);
        break;
      case "session_update":
        // Session heartbeats refresh process liveness without resetting attention silence.
        break;
    }
  }
}
