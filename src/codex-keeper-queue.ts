import { createHash } from "node:crypto";
import WebSocket from "ws";
import { codexControlSocket, startQueuedCodexThread } from "./codex-queue-start.js";
import type { NativeWakeResult } from "./native-wake.js";

// Send private keeper text over the local control socket, never in process arguments.
function queueCall(socketPath: string, timeout: number, method: string,
  params: () => object | null): Promise<{ sent: boolean; result?: Record<string, unknown> }> {
  return new Promise(resolve => {
    let socket: WebSocket;
    try { socket = new WebSocket(`ws+unix://${socketPath}:/`); }
    catch { resolve({ sent: false }); return; }
    let sent = false, done = false;
    const finish = (result?: Record<string, unknown>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      resolve({ sent, result });
    };
    const timer = setTimeout(() => finish(), timeout);
    socket.on("error", () => finish());
    socket.on("close", () => finish());
    socket.on("open", () => socket.send(JSON.stringify({ id: 1, method: "initialize",
      params: { clientInfo: { name: "talking_stick", version: "1" }, capabilities: { experimentalApi: true } } })));
    socket.on("message", raw => {
      if (done) return;
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.id !== (sent ? 2 : 1)) return;
        if (msg.error || !msg.result) return finish();
        if (sent) return finish(msg.result);
        socket.send(JSON.stringify({ method: "initialized", params: {} }));
        const input = params();
        if (!input) return finish();
        sent = true;
        socket.send(JSON.stringify({ id: 2, method: "thread/queue/" + method, params: input }));
      } catch { finish(); }
    });
  });
}

function batchId(threadId: string, text: string) {
  return "tt-keeper-" + createHash("sha256").update(threadId).update("\0").update(text).digest("hex");
}

export async function queueKeeperBatch(threadId: string, socket: string, timeout: number,
  prepare: () => string | null, acknowledged: () => boolean): Promise<NativeWakeResult> {
  let text = "";
  const { sent, result } = await queueCall(socket, timeout, "add", () => {
    text = prepare() ?? "";
    if (!text) return null;
    return { threadId, input: [{ type: "text", text, text_elements: [] }], clientUserMessageId: batchId(threadId, text) };
  });
  if (!sent) return { outcome: "failed", error: "native_wake_unavailable", local: true };
  const receipt = result?.queuedSubmission as { id?: string; clientUserMessageId?: string } | undefined;
  if (typeof receipt?.id !== "string" || !receipt.id || receipt.clientUserMessageId !== batchId(threadId, text)) {
    return { outcome: "ambiguous", error: "codex_queue_unconfirmed" };
  }
  const started = await startQueuedCodexThread(threadId, receipt.id, socket, timeout, undefined, acknowledged);
  // Catch an ACK that raced insertion or the daemon's queue-head read.
  if (!started.started && acknowledged()) await pruneKeeperBatch(threadId, tokens => tokens.length > 0,
    socket, receipt.id, text);
  return started.started ? { outcome: "queued" } : { outcome: "queued", error: "codex_turn_start_unconfirmed" };
}

// Never delete by position or by matching a phrase. Preserve edits, partial batches,
// and every unrelated submission, even when the native queue has been reordered.
export async function pruneKeeperBatch(threadId: string, reviewed: (tokens: string[]) => boolean,
  socket = codexControlSocket(), expectedId?: string, expectedText?: string) {
  const { result } = await queueCall(socket, 500, "list", () => ({ threadId, limit: 100 }));
  if (!Array.isArray(result?.data)) return;
  for (const row of result.data) {
    if (typeof row?.id !== "string" || !row.id || (expectedId && row.id !== expectedId) ||
        !Array.isArray(row.input) || row.input.length !== 1 || row.input[0]?.type !== "text") continue;
    const text = row.input[0].text;
    if (typeof text !== "string" || (expectedText && text !== expectedText) ||
        row.clientUserMessageId !== batchId(threadId, text)) continue;
    const tokens = Array.from(text.matchAll(/^\[talking-stick\] .* · ack: tt ack ([a-z2-9]{8})$/gm), m => m[1]);
    if (!tokens.length || !reviewed(tokens)) continue;
    await queueCall(socket, 500, "delete", () => ({ threadId, queuedSubmissionId: row.id }));
    return;
  }
}
