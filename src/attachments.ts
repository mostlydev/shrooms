import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { isSqliteBusy, ProtocolError } from "./errors.js";
import { openSqlite } from "./sqlite.js";

// Images attached to room messages. Every attachment is a copy in the data
// directory named by its content hash, so a pasted temp file or a moved
// original never breaks a message, and agents on this machine open it with
// their own image tools from the absolute path the message carries.

export interface MessageAttachment {
  path: string;
  mime: string;
  bytes: number;
  sha256: string;
  /** The original file name, when there was one. */
  name?: string;
}

export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp"
};

/** The image type of `data` by its magic bytes, or null when it is not one we accept. */
export function sniffImageMime(data: Uint8Array): string | null {
  const starts = (...bytes: number[]) => bytes.every((byte, index) => data[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && Buffer.from(data.subarray(8, 12)).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

export function attachmentsDir(dataDir: string): string {
  return path.join(dataDir, "attachments");
}

function extensionFor(mime: unknown): string | null {
  return typeof mime === "string" && Object.hasOwn(EXTENSIONS, mime) ? EXTENSIONS[mime] : null;
}

/**
 * Whether `file` is an intact stored object: a regular file (not a link)
 * directly inside the store, whose bytes have the given size, type, and hash.
 */
function isStoredObject(file: string, dir: string, expected: { mime: string; bytes: number; sha256: string }): boolean {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size !== expected.bytes) return false;
    if (fs.realpathSync(path.dirname(file)) !== fs.realpathSync(dir)) return false;
    const data = fs.readFileSync(file);
    return data.byteLength === expected.bytes && sniffImageMime(data) === expected.mime &&
      crypto.createHash("sha256").update(data).digest("hex") === expected.sha256;
  } catch {
    return false;
  }
}

const ATTACHMENT_LOCK_TIMEOUT_MS = 5_000;

/**
 * OS-level process-lifetime lock file for the attachment store. SQLite's
 * `BEGIN IMMEDIATE` acquires an exclusive writer lock backed by POSIX fcntl /
 * Windows LockFileEx, so the kernel releases it immediately on process crash
 * (no stale lock files, no reaper race, and no timeout-based lock breaking).
 */
export function attachmentLockPath(dataDir: string): string {
  return path.join(dataDir, ".attachments.lock");
}

function withAttachmentStoreLock<T>(
  dataDir: string,
  options: { blocking: boolean; timeoutMs?: number },
  fn: () => T
): { acquired: true; value: T } | { acquired: false } {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const timeout = options.blocking ? (options.timeoutMs ?? ATTACHMENT_LOCK_TIMEOUT_MS) : 0;
  let db: ReturnType<typeof openSqlite> | undefined;
  let locked = false;
  try {
    try {
      db = openSqlite(attachmentLockPath(dataDir), { timeout });
      db.exec("BEGIN IMMEDIATE");
      locked = true;
    } catch (error) {
      if (!options.blocking && isSqliteBusy(error)) return { acquired: false };
      throw error;
    }
    return { acquired: true, value: fn() };
  } finally {
    if (locked && db) {
      try { db.exec("ROLLBACK"); } catch { /* closing releases the OS lock */ }
    }
    if (db) {
      try { db.close(); } catch { /* best effort */ }
    }
  }
}

/** Stores image bytes once per content hash and describes the stored copy. */
export function storeAttachment(
  data: Uint8Array,
  options: { dataDir: string; name?: string; lockTimeoutMs?: number }
): MessageAttachment {
  const mime = sniffImageMime(data);
  if (!mime) throw new Error("Only PNG, JPEG, GIF, and WebP images can be attached.");
  if (data.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Images larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB cannot be attached.`);
  }
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  const dir = attachmentsDir(options.dataDir);
  const file = path.join(dir, `${sha256}.${EXTENSIONS[mime]}`);
  withAttachmentStoreLock(options.dataDir, { blocking: true, timeoutMs: options.lockTimeoutMs }, () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Reuse a stored copy only while it is intact; renaming over a damaged
    // object (or a link planted at its name) replaces it, not its target.
    if (!isStoredObject(file, dir, { mime, bytes: data.byteLength, sha256 })) {
      writeFileAtomic(file, Buffer.from(data));
    } else {
      // Refresh mtime so a re-attached draft image is not mistaken for an abandoned orphan.
      try { const now = new Date(); fs.utimesSync(file, now, now); } catch { /* best effort */ }
    }
  });
  return { path: file, mime, bytes: data.byteLength, sha256, ...(options.name ? { name: options.name } : {}) };
}

/** Copies an image file into the store. */
export function attachFile(file: string, options: { dataDir: string }): MessageAttachment {
  let data: Buffer;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`${file} is not a file.`);
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Images larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB cannot be attached.`);
    }
    data = fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`No such file: ${file}`);
    throw error;
  }
  return storeAttachment(data, { dataDir: options.dataDir, name: path.basename(file) });
}

/**
 * Checks attachments arriving with a message against the store itself: each
 * must name an intact stored object (see isStoredObject), so a message never
 * points an agent at a missing, altered, or arbitrary file.
 */
export function validateAttachments(value: unknown, dataDir: string, now?: Date): MessageAttachment[] {
  if (value === undefined || value === null) return [];
  const invalid = (message: string) => new ProtocolError("invalid_attachment", message);
  if (!Array.isArray(value)) throw invalid("attachments must be an array.");
  if (value.length > MAX_ATTACHMENTS) throw invalid(`At most ${MAX_ATTACHMENTS} attachments per message.`);
  const dir = attachmentsDir(dataDir);
  const stamp = now ?? new Date();
  return value.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const { path: file, mime, bytes, sha256, name } = item;
    const extension = extensionFor(mime);
    if (!extension) throw invalid("Attachments must be PNG, JPEG, GIF, or WebP images.");
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw invalid("Attachment sha256 must be 64 hex characters.");
    if (typeof file !== "string" || file !== path.join(dir, `${sha256}.${extension}`)) {
      throw invalid("Attachments must be stored images (use `tt msg send --attach <file>`).");
    }
    if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_ATTACHMENT_BYTES) {
      throw invalid("Attachment bytes must be a positive size within the limit.");
    }
    if (!isStoredObject(file, dir, { mime: mime as string, bytes, sha256 })) {
      throw invalid(`The stored image ${path.basename(file)} is missing or does not match its description; attach it again.`);
    }
    try { fs.utimesSync(file, stamp, stamp); } catch { /* best effort */ }
    const label = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120) : "";
    return { path: file, mime: mime as string, bytes, sha256, ...(label ? { name: label } : {}) };
  });
}

/**
 * Re-checks validated attachments inside the message write transaction so
 * concurrent attachment GC cannot unlink a file between validation and commit.
 */
export function reverifyValidatedAttachments(attachments: readonly MessageAttachment[], dataDir: string, now?: Date): void {
  if (!attachments.length) return;
  const dir = attachmentsDir(dataDir);
  const stamp = now ?? new Date();
  for (const attachment of attachments) {
    const file = attachment.path;
    let ok = false;
    try {
      const stat = fs.lstatSync(file);
      ok = stat.isFile() && stat.size === attachment.bytes && fs.realpathSync(path.dirname(file)) === fs.realpathSync(dir);
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new ProtocolError("invalid_attachment",
        `The stored image ${path.basename(file)} is missing or does not match its description; attach it again.`);
    }
    try { fs.utimesSync(file, stamp, stamp); } catch { /* best effort */ }
  }
}

/** The attachments of a message payload, ignoring anything malformed. */
export function payloadAttachments(payload: unknown): MessageAttachment[] {
  const list = (payload as { attachments?: unknown } | null)?.attachments;
  if (!Array.isArray(list)) return [];
  return list.filter((entry): entry is MessageAttachment => {
    const item = (entry ?? {}) as Record<string, unknown>;
    return typeof item.path === "string" && typeof item.mime === "string" && typeof item.bytes === "number";
  });
}

export const DEFAULT_ATTACHMENT_ORPHAN_GRACE_MS = 60 * 60_000;
const STORED_ATTACHMENT_FILE = /^[0-9a-f]{64}\.(?:png|jpg|gif|webp)$/;

/** Extracts content-addressed attachment basenames from raw event payload JSON strings. */
export function extractReferencedAttachmentNames(payloadJsons: Iterable<string>): Set<string> {
  const names = new Set<string>();
  for (const raw of payloadJsons) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      for (const att of payloadAttachments(parsed)) {
        const base = path.basename(att.path);
        if (STORED_ATTACHMENT_FILE.test(base)) names.add(base);
      }
    } catch {
      // Ignore malformed JSON payloads.
    }
  }
  return names;
}

/** Fast lock-free scan for stored attachments older than `minAgeMs`. */
export function scanAgedAttachments(
  dataDir: string,
  options: { nowMs?: number; minAgeMs?: number } = {}
): string[] {
  const dir = attachmentsDir(dataDir);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const nowMs = options.nowMs ?? Date.now();
  const minAgeMs = options.minAgeMs ?? DEFAULT_ATTACHMENT_ORPHAN_GRACE_MS;
  const aged: string[] = [];
  for (const name of entries) {
    if (!STORED_ATTACHMENT_FILE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isFile()) continue;
      if (nowMs - stat.mtimeMs < minAgeMs) continue;
      aged.push(name);
    } catch {
      // Best effort: concurrent removal or unreadable entry.
    }
  }
  return aged;
}

/**
 * Unlinks candidate attachment files that remain unreferenced and older than
 * `minAgeMs`. Callers hold the SQLite write lock so reference checks, mtime
 * checks, and unlinks serialize with message attachment validation and commit.
 */
export function unlinkAgedUnreferencedAttachments(
  dataDir: string,
  candidates: Iterable<string>,
  referencedNames: ReadonlySet<string>,
  options: { nowMs?: number; minAgeMs?: number; limit?: number } = {}
): string[] {
  const dir = attachmentsDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  const nowMs = options.nowMs ?? Date.now();
  const minAgeMs = options.minAgeMs ?? DEFAULT_ATTACHMENT_ORPHAN_GRACE_MS;
  const limit = options.limit ?? 50;
  const result = withAttachmentStoreLock(dataDir, { blocking: false }, () => {
    const removed: string[] = [];
    for (const name of candidates) {
      if (removed.length >= limit) break;
      if (!STORED_ATTACHMENT_FILE.test(name) || referencedNames.has(name)) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.lstatSync(full);
        if (!stat.isFile()) continue;
        if (nowMs - stat.mtimeMs < minAgeMs) continue;
        fs.unlinkSync(full);
        removed.push(name);
      } catch {
        // Best effort: concurrent removal or unreadable entry.
      }
    }
    return removed;
  });
  return result.acquired ? result.value : [];
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** One line per attachment, as the chat shows it; `index` is its place in the message. */
export function describeAttachment(attachment: MessageAttachment, index: number): string {
  return `[Image #${index + 1}: ${attachment.path} (${attachment.mime}, ${formatBytes(attachment.bytes)})]`;
}

/**
 * One line per attachment, as agents receive it. A bare path does not become
 * pixels in every harness (Grok's hooks carry text only), so the line asks
 * for the read that does.
 */
export function attachmentInstruction(attachment: MessageAttachment, index: number): string {
  return `Image #${index + 1} attached at ${attachment.path} (${attachment.mime}, ${formatBytes(attachment.bytes)}). Read that file to see it.`;
}
