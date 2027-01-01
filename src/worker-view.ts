import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { hasEmbeddedNul, safeBodyPreview, WAIT_EVENT_BODY_MAX_BYTES } from "./message-limits.js";
import type { RoomEvent } from "./types.js";

// One completed ACP text result, with space for the proof. Never cut a body.
const MAX_FRAME = 8192;
export type ViewContext = { endpoint: string; secret: string; session: string; turn: string };
export type ObservedRead = { after: number; frame: string };
export function turnDigest(id: string) {
  return createHash("sha256").update(id).digest("hex");
}

function sign(ctx: ViewContext, nonce: string, json: string) {
  return createHmac("sha256", ctx.secret).update(JSON.stringify([
    "tt.events.read.v1", ctx.endpoint, ctx.session, ctx.turn, nonce, json
  ])).digest("hex");
}

export function readContext(env: NodeJS.ProcessEnv, session?: string | null): ViewContext | undefined {
  const { TT_SERVER_PROCESS_FILE: file, TT_SERVER_ENDPOINT: endpoint, TT_SERVER_TOKEN: secret } = env;
  if (!file || !endpoint || !secret || !session) return;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) return;
    const evidence = JSON.parse(fs.readFileSync(file, "utf8"));
    if (evidence.endpoint === endpoint && evidence.token_hash === turnDigest(secret) &&
        typeof evidence.view_turn === "string" && evidence.view_turn.length === 64) {
      return { endpoint, secret, session, turn: evidence.view_turn };
    }
  } catch { /* Without managed evidence the view remains read-only. */ }
}

export const WORKER_VIEW_MAX_EVENT_BYTES = MAX_FRAME - 1024;

/**
 * Replaces an oversized or NUL-containing message body with a bounded preview
 * plus exact byte count and retrieval command so receipt-consuming views never
 * stall or get truncated by harness tool-output limits.
 */
export function boundEventForCompactView(
  event: RoomEvent,
  roomId: string,
  maxBodyBytes = WAIT_EVENT_BODY_MAX_BYTES,
  maxEncodedEventBytes?: number
): RoomEvent {
  const payload = event.payload;
  if (!payload || typeof payload.body !== "string" || payload.body.length === 0) return event;
  const rawBytes = Buffer.byteLength(payload.body, "utf8");
  const hasNul = hasEmbeddedNul(payload.body);
  const encodedOverflow = maxEncodedEventBytes !== undefined &&
    Buffer.byteLength(JSON.stringify(event), "utf8") > maxEncodedEventBytes;
  if (!hasNul && rawBytes <= maxBodyBytes && !encodedOverflow) return event;
  return {
    ...event,
    payload: {
      ...payload,
      body: safeBodyPreview(payload.body),
      body_bytes: rawBytes,
      body_truncated: true,
      read_command: `tt msg read ${event.event_seq} --in ${roomId} --output <file>`
    }
  };
}

/** Deterministic worker-view projection shared by renderWorkerView and acceptWorkerView. */
export function projectWorkerViewEvent(event: RoomEvent, roomId: string): RoomEvent {
  // Show any ordinary message whole if its encoded JSON fits in one frame;
  // compact only when it contains NUL or cannot fit on its own.
  return boundEventForCompactView(event, roomId, WORKER_VIEW_MAX_EVENT_BYTES, WORKER_VIEW_MAX_EVENT_BYTES);
}

export function renderWorkerView(room_id: string, agent_id: string, after: number, rows: RoomEvent[], ctx?: ViewContext) {
  const events: RoomEvent[] = [];
  for (const row of rows) {
    const compact = projectWorkerViewEvent(row, room_id);
    if (events.length === 16 || Buffer.byteLength(JSON.stringify([...events, compact])) > MAX_FRAME - 1024) break;
    events.push(compact);
  }
  const view = { room_id, agent_id, after, events, more: events.length < rows.length };
  if (!ctx || !events.length) return JSON.stringify({ ...view, audit_only: true });
  const nonce = randomBytes(16).toString("hex");
  const frame = JSON.stringify({ ...view, view_proof: { nonce, mac: sign(ctx, nonce, JSON.stringify(view)) } });
  return Buffer.byteLength(frame) <= MAX_FRAME ? frame : JSON.stringify({ room_id, agent_id, after, events: [], more: true, audit_only: true });
}

export function verifyWorkerView(read: ObservedRead, ctx: ViewContext) {
  if (Buffer.byteLength(read.frame) > MAX_FRAME) return;
  try {
    const { room_id, agent_id, after, events, more, view_proof } = JSON.parse(read.frame);
    if (typeof room_id !== "string" || typeof agent_id !== "string" || after !== read.after ||
        !Array.isArray(events) || !events.length || events.length > 16 || typeof more !== "boolean") return;
    const { nonce, mac } = view_proof;
    if (typeof nonce !== "string" || !/^[a-f0-9]{32}$/.test(nonce) || typeof mac !== "string" || !/^[a-f0-9]{64}$/.test(mac)) return;
    const view = { room_id, agent_id, after, events: events as RoomEvent[], more };
    if (JSON.stringify({ ...view, view_proof: { nonce, mac } }) !== read.frame ||
        !timingSafeEqual(Buffer.from(mac), Buffer.from(sign(ctx, nonce, JSON.stringify(view))))) return;
    return { ...view, nonceHash: turnDigest(nonce) };
  } catch { return; }
}

// Metadata, quoted model text and partial tool chunks are never reads.
export class ReadObserver {
  private readonly starts = new Map<string, number>();
  observe(update: Record<string, unknown>, first: boolean): ObservedRead | undefined {
    const id = update.toolCallId;
    if (typeof id !== "string" || !id || id.length > 512) return;
    const after = this.starts.get(id);
    if (after !== undefined && update.sessionUpdate === "tool_call_update" && update.status === "in_progress" &&
        update.content === undefined && update.rawInput === undefined && update.rawOutput === undefined) return;
    this.starts.delete(id);
    if (first && update.sessionUpdate === "tool_call" && this.starts.size < 64 &&
        [undefined, "pending", "in_progress"].includes(update.status as string) && update.rawOutput === undefined && update.content === undefined &&
        (update.kind === undefined || update.kind === "execute")) {
      const command = (update.rawInput as { command?: unknown })?.command;
      const match = typeof command === "string" && /^tt events --read --after (0|[1-9][0-9]*) --json$/.exec(command);
      if (match && Number.isSafeInteger(Number(match[1]))) this.starts.set(id, Number(match[1]));
      return;
    }
    if (after === undefined || update.sessionUpdate !== "tool_call_update" || update.status !== "completed" ||
        update.rawInput !== undefined || update.truncated === true || update.isError === true ||
        (update.exitCode !== undefined && update.exitCode !== 0)) return;
    const parts = update.content;
    const item = Array.isArray(parts) && parts.length === 1 ? parts[0] : undefined;
    const text = item?.type === "content" && item.content?.type === "text" ? item.content.text : undefined;
    if (parts !== undefined && typeof text !== "string") return;
    if (text !== undefined && update.rawOutput !== undefined && text !== update.rawOutput) return;
    const frame = text ?? update.rawOutput;
    if (typeof frame === "string" && frame.includes('"view_proof"')) return { after, frame: frame.replace(/\r?\n$/, "") };
  }
}
