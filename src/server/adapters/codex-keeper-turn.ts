type Frame = Record<string, unknown>;
function frame(value: unknown): Frame {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Frame : {};
}

// Both the submit response and the completion stream can arrive first. Never
// route an answer by text, by whichever request is pending, or by thread alone.
export class CodexKeeperTurn {
  private turnId?: string;
  private accepted = false;
  private echoed = false;
  private answer?: string;
  private complete = false;
  private settled = false;
  private finish!: (answer: string | null) => void;
  readonly result = new Promise<string | null>(resolve => { this.finish = resolve; });

  constructor(private threadId: string, private requestId: string) {}

  private match(id: unknown): boolean {
    if (typeof id !== "string" || !id.trim() || (this.turnId && this.turnId !== id)) {
      this.abort();
      return false;
    }
    this.turnId = id;
    return true;
  }

  abort(): void {
    this.settled = true;
    this.finish(null);
  }

  accept(id: unknown, bind: (turn: string) => boolean): void {
    if (this.settled || this.accepted || !this.match(id)) return;
    if (!bind(this.turnId!)) return this.abort();
    this.accepted = true;
    this.tryFinish();
  }

  observe(method: string, params: Frame): void {
    if (this.settled || this.complete || params.threadId !== this.threadId) return;
    if (method === "turn/started" || method === "turn/completed") {
      const turn = frame(params.turn);
      if (!this.match(turn.id) || method === "turn/started") return;
      if (turn.status !== "completed" || turn.error != null || !this.echoed || !this.answer) return this.abort();
      this.complete = true;
      this.tryFinish();
    } else if (method === "item/completed") {
      if (!this.match(params.turnId)) return;
      const item = frame(params.item);
      if (item.type === "userMessage") {
        if (item.clientId !== this.requestId || this.echoed) return this.abort();
        this.echoed = true;
      } else if (item.type === "agentMessage" && item.phase === "final_answer") {
        if (!this.echoed || this.answer !== undefined || typeof item.text !== "string" || !item.text.trim()) return this.abort();
        this.answer = item.text;
      }
    }
  }

  private tryFinish(): void {
    if (this.complete && this.accepted && !this.settled) {
      this.settled = true;
      this.finish(this.answer!);
    }
  }
}
