import { StringDecoder } from "node:string_decoder";
import { ProtocolError } from "./errors.js";

/** Short safe preview size used in bounded wake/hook/wait reference notices. */
export const MESSAGE_PREVIEW_MAX_BYTES = 512;

/** Maximum inline body size returned by receipt-consuming `tt wait` / worker-view frames. */
export const WAIT_EVENT_BODY_MAX_BYTES = 4096;

export interface Utf8SliceResult {
  body: string;
  body_bytes: number;
  offset: number;
  next_offset: number | null;
  has_nul: boolean;
}

/**
 * Decodes a SQLite text column fetched with `CAST(col AS BLOB)` so Node 24's
 * `node:sqlite` preserves bytes after an embedded NUL (`\0`).
 */
export function decodeSqliteTextColumn(value: unknown): string {
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
  }
  return typeof value === "string" ? value : "";
}

export function hasEmbeddedNul(text: string): boolean {
  return text.indexOf("\0") !== -1;
}

/**
 * Slices a UTF-8 string by zero-based byte offset and byte limit.
 *
 * Rules (aligned with native port G2):
 * - `body_bytes` is always the total UTF-8 byte length of the full string.
 * - `offset` is a 0-based UTF-8 byte offset; rejects negative, non-integer,
 *   past-EOF (`offset >= body_bytes` when `body_bytes > 0`, or `offset > 0`
 *   when empty), or mid-codepoint offsets (UTF-8 continuation bytes 0x80..0xBF).
 * - `limit` must be a positive integer; rounds the end down to a whole UTF-8
 *   code point. If 0 characters fit, throws a clear error naming `required_bytes`.
 * - `next_offset` is the next UTF-8 byte offset, or `null` at EOF.
 */
export function sliceUtf8Bytes(text: string, offset?: number, limit?: number): Utf8SliceResult {
  const buf = Buffer.from(text, "utf8");
  const total = buf.length;
  const hasNul = buf.includes(0);

  const start = offset ?? 0;
  if (!Number.isSafeInteger(start) || start < 0) {
    throw new ProtocolError("invalid_input", "Offset must be a non-negative integer.", {
      field: "offset",
      offset: start
    });
  }
  if (total === 0) {
    if (start > 0) {
      throw new ProtocolError("invalid_input", `Offset ${start} exceeds message length (0 bytes).`, {
        field: "offset",
        offset: start,
        supplied: total
      });
    }
  } else {
    if (start >= total) {
      throw new ProtocolError(
        "invalid_input",
        `Offset ${start} is at or past end of message (${total} bytes).`,
        { field: "offset", offset: start, supplied: total }
      );
    }
    if ((buf[start] & 0xc0) === 0x80) {
      throw new ProtocolError(
        "invalid_input",
        `Offset ${start} falls inside a multi-byte UTF-8 character.`,
        { field: "offset", offset: start }
      );
    }
  }

  let end = total;
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new ProtocolError("invalid_input", "Limit must be a positive integer.", {
        field: "limit",
        limit
      });
    }
    if (total > 0) {
      const rawEnd = Math.min(total, start + limit);
      end = rawEnd;
      if (rawEnd < total) {
        while (end > start && (buf[end] & 0xc0) === 0x80) {
          end -= 1;
        }
        if (end === start) {
          const lead = buf[start];
          const charBytes = Math.min(
            total - start,
            lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
          );
          throw new ProtocolError(
            "invalid_input",
            `Limit of ${limit} byte${limit === 1 ? "" : "s"} is too small for the ${charBytes}-byte UTF-8 character at offset ${start} (need at least ${charBytes} bytes).`,
            { field: "limit", limit, offset: start, required_bytes: charBytes }
          );
        }
      }
    }
  }

  const slice = buf.subarray(start, end).toString("utf8");
  return {
    body: slice,
    body_bytes: total,
    offset: start,
    next_offset: end < total ? end : null,
    has_nul: hasNul
  };
}

/**
 * Produces a short, bounded, single-line-safe preview without scanning an entire
 * multi-megabyte body. Strips NUL and control characters so reference envelopes
 * never carry unsafe control bytes.
 */
export function safeBodyPreview(body: string, maxBytes = MESSAGE_PREVIEW_MAX_BYTES): string {
  if (!body || maxBytes <= 0) return "";
  // Each UTF-16 code unit encodes to at least 1 UTF-8 byte, so slicing at
  // maxBytes + 64 code units is guaranteed to cover maxBytes UTF-8 bytes
  // without scanning a multi-megabyte string.
  const head = body.slice(0, maxBytes + 64);
  const cleaned = head
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const buf = Buffer.from(cleaned, "utf8");
  if (buf.length <= maxBytes) return cleaned;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString("utf8").trimEnd()}…`;
}

export function isStorageSizeError(error: unknown): boolean {
  if (error instanceof RangeError) return true;
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; errcode?: unknown; message?: unknown };
  if (err.code === "SQLITE_TOOBIG" || err.errcode === 18) return true;
  if (typeof err.message === "string" && /string or blob too big|Invalid string length/i.test(err.message)) {
    return true;
  }
  return false;
}

/**
 * What a portal list or stream shows of one message; its full text is read on
 * request. Many long previews in one thread are slow to lay out.
 */
export const MESSAGE_PREVIEW_BYTES = 4 * 1024;

/** Present only when `body` is a bounded preview (tt wait, worker view, portal) of a larger or NUL-containing stored body. */
export interface MessagePreviewMarks {
  /** Total UTF-8 byte length of the stored body. */
  body_bytes?: number;
  body_truncated?: boolean;
}

/**
 * The start of a text column and its full size. Read as bytes, because text
 * functions and some drivers stop at an embedded NUL.
 */
export function previewSql(text: string, bytes: number): { start: string; size: string } {
  const blob = `CAST(${text} AS BLOB)`;
  return { start: `substr(${blob}, 1, ${Math.max(1, Math.trunc(bytes))})`, size: `length(${blob})` };
}

/** Decodes a body's first bytes, leaving out a character the cut split. */
export function decodePreview(start: Uint8Array, size: number): { body: string } & MessagePreviewMarks {
  const body = new StringDecoder("utf8").write(Buffer.from(start));
  return size > start.byteLength ? { body, body_bytes: size, body_truncated: true } : { body };
}
