import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

type RpcMessage = {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
};

export type CodexTurnWatermark =
  | { kind: "empty" }
  | { kind: "turn"; latestTurnId: string };

export interface CodexQueueCorrelation {
  token: string;
  expectedText: string;
  baseline: CodexTurnWatermark | null;
}

export type CodexQueueStartResult =
  | { started: true; turnId: string; mode: "queue_start" | "auto_drain" }
  | { started: false };

const RECONCILE_POLL_DELAY_MS = 60;
const MAX_EMPTY_RECONCILE_POLLS = 3;
const MAX_NONEMPTY_RECONCILE_POLLS = 1;

export function codexControlSocket(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  return path.join(home, "app-server-control", "app-server-control.sock");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseRpcMessage(data: WebSocket.RawData): RpcMessage | null {
  let parsed: unknown;
  try { parsed = JSON.parse(data.toString()); }
  catch { return null; }
  if (!isRecord(parsed)) return null;
  return parsed as RpcMessage;
}

function nonEmptyTurnId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || /[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

function parseQueuedIds(result: Record<string, unknown>): string[] | null {
  if (result.nextCursor != null) return null;
  if (!Array.isArray(result.data)) return null;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of result.data) {
    if (!isRecord(entry)) return null;
    const id = nonEmptyTurnId(entry.id);
    if (!id || seen.has(id)) return null;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function isUnmaterializedThreadTurnsError(error: { code?: number; message?: string } | undefined): boolean {
  return error?.code === -32600 &&
    /not materialized yet; thread\/turns\/list is unavailable before first user message/i.test(error.message ?? "");
}

/**
 * Bounded read-only pre-queue turn watermark on an exact loaded thread.
 * Fails open to null on unavailable socket, unloaded thread, wrong thread,
 * malformed response, or timeout so it never blocks queueing.
 */
export function readCodexTurnBaseline(
  threadId: string,
  socketPath = codexControlSocket(),
  timeoutMs = 400
): Promise<CodexTurnWatermark | null> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: WebSocket;
    try {
      socket = new WebSocket(`ws+unix://${socketPath}:/`);
    } catch {
      resolve(null);
      return;
    }
    const finish = (watermark: CodexTurnWatermark | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      resolve(watermark);
    };
    const timer = setTimeout(() => {
      try { socket.terminate(); } catch { /* ignore */ }
      finish(null);
    }, Math.max(20, timeoutMs));
    const send = (method: string, id: number | undefined, params: Record<string, unknown>) => {
      socket.send(JSON.stringify({ method, ...(id === undefined ? {} : { id }), params }));
    };
    socket.on("open", () => send("initialize", 1, {
      clientInfo: { name: "talking_stick", title: "Talking Stick", version: "0.21.0" },
      capabilities: { experimentalApi: true }
    }));
    socket.on("message", (data) => {
      const message = parseRpcMessage(data);
      if (!message) { finish(null); return; }
      if (!message.id || settled) return;
      if (message.id === 3 && isUnmaterializedThreadTurnsError(message.error)) {
        finish({ kind: "empty" });
        return;
      }
      if (message.error || !isRecord(message.result)) { finish(null); return; }
      if (message.id === 1) {
        send("initialized", undefined, {});
        send("thread/read", 2, { threadId, includeTurns: false });
      } else if (message.id === 2) {
        const thread = message.result.thread as { id?: string; status?: { type?: string } } | undefined;
        if (!isRecord(thread) || thread.id !== threadId ||
            !["idle", "active"].includes(thread.status?.type ?? "")) { finish(null); return; }
        send("thread/turns/list", 3, { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
      } else if (message.id === 3) {
        const turns = message.result.data;
        if (!Array.isArray(turns)) { finish(null); return; }
        if (turns.length === 0) {
          finish(message.result.nextCursor == null ? { kind: "empty" } : null);
          return;
        }
        const first = turns[0];
        if (!isRecord(first)) { finish(null); return; }
        const latest = nonEmptyTurnId(first.id);
        finish(latest ? { kind: "turn", latestTurnId: latest } : null);
      }
    });
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
  });
}

function validateUserMessageItem(item: Record<string, unknown>): boolean {
  if (!Array.isArray(item.content)) return false;
  for (const part of item.content) {
    if (!isRecord(part) || typeof part.type !== "string" || !part.type) return false;
    if (part.type === "text" && typeof part.text !== "string") return false;
  }
  return true;
}

function validateFullTurnItems(record: Record<string, unknown>): unknown[] | null {
  if (record.itemsView !== "full") return null;
  if (!Array.isArray(record.items)) return null;
  for (const item of record.items) {
    if (!isRecord(item) || typeof item.type !== "string" || !item.type) return null;
    if (item.type === "userMessage" && !validateUserMessageItem(item)) return null;
  }
  return record.items;
}

function itemsMatchExactEnvelope(items: unknown[], expectedText: string, token: string): boolean {
  const userMessages = items.filter(
    (item): item is { type: "userMessage"; content?: unknown } =>
      isRecord(item) && item.type === "userMessage"
  );
  if (userMessages.length !== 1) return false;
  const content = userMessages[0]!.content;
  if (!Array.isArray(content) || content.length !== 1) return false;
  const part = content[0];
  if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return false;
  return part.text === expectedText && part.text.includes(token);
}

function matchAutoDrainedTurns(
  turnsResult: Record<string, unknown>,
  correlation: CodexQueueCorrelation
): { kind: "matched"; turnId: string } | { kind: "empty_new" } | { kind: "nonempty_unmatched" } | { kind: "invalid" } {
  const baseline = correlation.baseline;
  if (!baseline) return { kind: "invalid" };
  const data = turnsResult.data;
  if (!Array.isArray(data)) return { kind: "invalid" };

  // Require every entry in the returned page to be a valid object with a distinct non-empty turn ID.
  const validated: Array<{ id: string; record: Record<string, unknown> }> = [];
  const seenIds = new Set<string>();
  for (const entry of data) {
    if (!isRecord(entry)) return { kind: "invalid" };
    const id = nonEmptyTurnId(entry.id);
    if (!id || seenIds.has(id)) return { kind: "invalid" };
    seenIds.add(id);
    validated.push({ id, record: entry });
  }

  let newTurns: Array<{ id: string; record: Record<string, unknown> }>;
  if (baseline.kind === "empty") {
    // Require contiguous history back to empty (no truncated tail).
    if (turnsResult.nextCursor != null) return { kind: "invalid" };
    newTurns = validated;
  } else {
    const boundaryIdx = validated.findIndex((entry) => entry.id === baseline.latestTurnId);
    if (boundaryIdx < 0) return { kind: "invalid" };
    newTurns = validated.slice(0, boundaryIdx);
  }

  if (newTurns.length === 0) return { kind: "empty_new" };

  // Require every new turn to carry complete full items before trusting any match.
  const matches: string[] = [];
  for (const { id, record } of newTurns) {
    const items = validateFullTurnItems(record);
    if (!items) return { kind: "invalid" };
    if (itemsMatchExactEnvelope(items, correlation.expectedText, correlation.token)) {
      matches.push(id);
    }
  }
  if (matches.length === 1) return { kind: "matched", turnId: matches[0]! };
  if (matches.length > 1) return { kind: "invalid" };
  return { kind: "nonempty_unmatched" };
}

// The queue command stores the wake text. After an interrupted turn, Codex can
// leave that submission queued indefinitely, whereas an active interactive TUI
// may auto-drain the queued item immediately before thread/queue/start runs.
// Start the stored item at most once by exact queuedSubmissionId when idle and
// at queue head, never submitting a second copy of the text. If the submission
// was already dequeued by a live consumer, confirm ONLY via a valid pre-insert
// watermark and an exact, unique userMessage match on this exact loaded thread.
export function startQueuedCodexThread(
  threadId: string,
  queuedSubmissionId: string,
  socketPath = codexControlSocket(),
  timeoutMs = 3_000,
  correlation?: CodexQueueCorrelation,
  skipStart?: () => boolean
): Promise<CodexQueueStartResult> {
  return new Promise((resolve) => {
    let settled = false;
    let pollTimer: NodeJS.Timeout | null = null;
    const deadline = Date.now() + Math.max(20, timeoutMs);
    let socket: WebSocket;
    try {
      socket = new WebSocket(`ws+unix://${socketPath}:/`);
    } catch {
      resolve({ started: false });
      return;
    }

    const canCorrelate = Boolean(
      correlation &&
      correlation.baseline !== null &&
      correlation.token.trim().length > 0 &&
      correlation.expectedText.length > 0 &&
      correlation.expectedText.includes(correlation.token)
    );

    let hasInProgressTurn = false;
    let reconcileReqId = 10;
    let emptyPolls = 0;
    let nonEmptyPolls = 0;

    const finish = (result: CodexQueueStartResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      try { socket.close(); } catch { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { socket.terminate(); } catch { /* ignore */ }
      finish({ started: false });
    }, Math.max(20, timeoutMs));
    const send = (method: string, id: number | undefined, params: Record<string, unknown>) => {
      socket.send(JSON.stringify({ method, ...(id === undefined ? {} : { id }), params }));
    };
    const requestAutoDrainTurns = () => {
      if (!canCorrelate || settled) { finish({ started: false }); return; }
      const id = reconcileReqId++;
      send("thread/turns/list", id, { threadId, limit: 10, sortDirection: "desc", itemsView: "full" });
    };
    const scheduleReconcileRetry = () => {
      const remaining = deadline - Date.now();
      if (settled || remaining <= RECONCILE_POLL_DELAY_MS + 10) {
        finish({ started: false });
        return;
      }
      pollTimer = setTimeout(() => {
        pollTimer = null;
        if (!settled) requestAutoDrainTurns();
      }, RECONCILE_POLL_DELAY_MS);
    };

    socket.on("open", () => send("initialize", 1, {
      clientInfo: { name: "talking_stick", title: "Talking Stick", version: "0.21.0" },
      capabilities: { experimentalApi: true }
    }));
    socket.on("message", (data) => {
      const message = parseRpcMessage(data);
      if (!message) { finish({ started: false }); return; }
      if (!message.id || settled) return;

      if (message.id === 5) {
        // Response to exact thread/queue/start.
        if (!message.error && isRecord(message.result)) {
          const turn = message.result.turn;
          const turnId = isRecord(turn) ? nonEmptyTurnId(turn.id) : null;
          finish(turnId ? { started: true, turnId, mode: "queue_start" } : { started: false });
          return;
        }
        // A racing native consumer may have auto-drained this submission between
        // thread/queue/list and thread/queue/start. Re-verify absence from the
        // queue before any read-only auto-drain correlation.
        if (!canCorrelate) { finish({ started: false }); return; }
        send("thread/queue/list", 6, { threadId });
        return;
      }

      if (message.id === 3 && isUnmaterializedThreadTurnsError(message.error)) {
        hasInProgressTurn = false;
        send("thread/queue/list", 4, { threadId });
        return;
      }
      if (message.id >= 10 && isUnmaterializedThreadTurnsError(message.error)) {
        if (emptyPolls < MAX_EMPTY_RECONCILE_POLLS) {
          emptyPolls += 1;
          scheduleReconcileRetry();
          return;
        }
        finish({ started: false });
        return;
      }
      if (message.error || !isRecord(message.result)) { finish({ started: false }); return; }

      if (message.id === 1) {
        send("initialized", undefined, {});
        send("thread/read", 2, { threadId, includeTurns: false });
      } else if (message.id === 2) {
        const thread = message.result.thread as { id?: string; status?: { type?: string } } | undefined;
        if (!isRecord(thread) || thread.id !== threadId ||
            !["idle", "active"].includes(thread.status?.type ?? "")) { finish({ started: false }); return; }
        send("thread/turns/list", 3, { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
      } else if (message.id === 3) {
        const turns = message.result.data;
        if (!Array.isArray(turns)) { finish({ started: false }); return; }
        for (const entry of turns) {
          if (!isRecord(entry) || !nonEmptyTurnId(entry.id) || typeof entry.status !== "string") {
            finish({ started: false });
            return;
          }
        }
        hasInProgressTurn = (turns[0] as { status?: string } | undefined)?.status === "inProgress";
        if (hasInProgressTurn && !canCorrelate) { finish({ started: false }); return; }
        send("thread/queue/list", 4, { threadId });
      } else if (message.id === 4) {
        const queuedIds = parseQueuedIds(message.result);
        if (!queuedIds) { finish({ started: false }); return; }
        const present = queuedIds.includes(queuedSubmissionId);
        if (hasInProgressTurn) {
          // If still queued, another turn is running; never claim start.
          if (present) { finish({ started: false }); return; }
          requestAutoDrainTurns();
          return;
        }
        if (queuedIds[0] === queuedSubmissionId) {
          // The queue receipt and socket round trips can race inbox catch-up.
          // Only skip our explicit start. The native queue remains untouched.
          let redundant = false;
          try { redundant = skipStart?.() === true; } catch { /* uncertain: preserve the wake */ }
          if (redundant) { finish({ started: false }); return; }
          send("thread/queue/start", 5, { threadId, queuedSubmissionId });
          return;
        }
        // A submission queued behind another head stays queued; never start an unrelated head.
        if (present || !canCorrelate) { finish({ started: false }); return; }
        requestAutoDrainTurns();
      } else if (message.id === 6) {
        const queuedIds = parseQueuedIds(message.result);
        if (!queuedIds || queuedIds.includes(queuedSubmissionId)) {
          finish({ started: false });
          return;
        }
        requestAutoDrainTurns();
      } else if (message.id >= 10) {
        const outcome = matchAutoDrainedTurns(message.result, correlation!);
        if (outcome.kind === "matched") {
          finish({ started: true, turnId: outcome.turnId, mode: "auto_drain" });
          return;
        }
        if (outcome.kind === "empty_new" && emptyPolls < MAX_EMPTY_RECONCILE_POLLS) {
          emptyPolls += 1;
          scheduleReconcileRetry();
          return;
        }
        if (outcome.kind === "nonempty_unmatched" && nonEmptyPolls < MAX_NONEMPTY_RECONCILE_POLLS) {
          nonEmptyPolls += 1;
          scheduleReconcileRetry();
          return;
        }
        finish({ started: false });
      }
    });
    socket.on("error", () => finish({ started: false }));
    socket.on("close", () => finish({ started: false }));
  });
}
