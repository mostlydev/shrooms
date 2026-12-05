import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HARNESS_COMMAND_MAPPING } from "./harness-model.js";
import { deriveCommandLabel } from "./identity.js";
import { createSystemProcessInspector, type ProcessInspector } from "./process-utils.js";
import type { VisitorReturnTransportName } from "./types.js";

const MAX_SESSION_FILE_BYTES = 64 * 1024;
const START_TIME_TOLERANCE_MS = 30_000;

export interface KeeperSessionProofInput {
  transport: VisitorReturnTransportName;
  harness_session_id: string;
  host_id: string;
  pid: number;
  process_started_at: string;
  address: string;
}

export type KeeperSessionProofVerifier = (input: KeeperSessionProofInput) => boolean;

export interface KeeperSessionProofOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  getuid?: () => number;
  inspector?: ProcessInspector;
  canRefresh?: () => boolean;
}

interface ClaudeSessionRecord {
  pid?: unknown;
  sessionId?: unknown;
  messagingSocketPath?: unknown;
  startedAt?: unknown;
  procStart?: unknown;
}

/**
 * Service-side native session ownership proof for keeper in-place reattach.
 *
 * - `claude_inbox`: independently reads `${CLAUDE_CONFIG_DIR:-~/.claude}/sessions/${pid}.json`
 *   (regular non-symlink file owned by the current OS user, <= 64 KiB) and verifies that:
 *     1. `record.pid === caller.pid`
 *     2. `record.sessionId === existing.harness_session_id.slice("harness:".length)`
 *     3. `normalizeSocketPath(record.messagingSocketPath) === normalizeSocketPath(caller.address)`
 *     4. `record.startedAt` (epoch ms) and/or `record.procStart` agree with OS `caller.process_started_at`
 *        within +-30s (blocks stale `<pid>.json` files from recycled PIDs)
 *     5. OS `ProcessInspector.inspect(caller.pid)` confirms a live `claude` process with exact matching
 *        `startTime`.
 * - `codex_queue` and any other transport without a service-verifiable PID<->session record:
 *   always returns `false` (fails closed into the existing operator-approval flow).
 */
export function createDefaultKeeperSessionProofVerifier(
  options: KeeperSessionProofOptions = {}
): KeeperSessionProofVerifier {
  const platform = options.platform ?? process.platform;
  const inspector =
    options.inspector ??
    createSystemProcessInspector({
      platform,
      cacheTtlMs: platform === "win32" ? 5_000 : 1_000,
      canRefresh: options.canRefresh
    });

  return (input: KeeperSessionProofInput): boolean => {
    if (input.transport !== "claude_inbox") {
      // Codex and other transports lack a service-side PID<->session proof; fail closed.
      return false;
    }
    return verifyClaudeInboxSessionProof(input, { ...options, platform, inspector });
  };
}

function verifyClaudeInboxSessionProof(
  input: KeeperSessionProofInput,
  options: KeeperSessionProofOptions & { platform: NodeJS.Platform; inspector: ProcessInspector }
): boolean {
  if (!Number.isSafeInteger(input.pid) || input.pid <= 1) return false;
  if (!input.harness_session_id.startsWith("harness:")) return false;
  const sessionId = input.harness_session_id.slice("harness:".length);
  if (!sessionId) return false;
  const callerStart = input.process_started_at.trim();
  if (!callerStart) return false;
  const callerStartMs = Date.parse(callerStart);
  if (!Number.isFinite(callerStartMs)) return false;
  if (!input.address.trim()) return false;

  // 1. OS process inspection: must be a live Claude process with exact matching startTime.
  const inspected = options.inspector.inspect(input.pid);
  if (!inspected?.startTime || inspected.startTime.trim() !== callerStart) return false;
  if (HARNESS_COMMAND_MAPPING[deriveCommandLabel(inspected.command)] !== "claude") return false;

  // 2. Independently read the Claude session file from the service's own environment.
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const claudeConfigDir = nonEmpty(env.CLAUDE_CONFIG_DIR) ?? path.join(homeDir, ".claude");
  const sessionFile = path.join(claudeConfigDir, "sessions", `${input.pid}.json`);

  const record = readSafeClaudeSessionRecord(sessionFile, options.platform, options.getuid);
  if (!record) return false;

  // 3. Cross-check pid, sessionId, messagingSocketPath, and start timestamp.
  if (record.pid !== input.pid) return false;
  if (typeof record.sessionId !== "string" || record.sessionId !== sessionId) return false;
  if (typeof record.messagingSocketPath !== "string" || !record.messagingSocketPath.trim()) return false;
  if (normalizeSocketPath(record.messagingSocketPath, options.platform) !== normalizeSocketPath(input.address, options.platform)) {
    return false;
  }

  return sessionStartMatches(record, callerStart, callerStartMs);
}

function readSafeClaudeSessionRecord(
  filePath: string,
  platform: NodeJS.Platform,
  getuid?: () => number
): ClaudeSessionRecord | null {
  const uid = platform === "win32" ? null : (getuid ?? (typeof process.getuid === "function" ? () => process.getuid!() : null))?.();
  if (platform !== "win32" && uid === null) return null;

  let fd: number | null = null;
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_SESSION_FILE_BYTES) return null;
    if (uid !== null && lstat.uid !== uid) return null;

    const flags = fs.constants.O_RDONLY | (platform !== "win32" && fs.constants.O_NOFOLLOW ? fs.constants.O_NOFOLLOW : 0);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SESSION_FILE_BYTES) return null;
    if (uid !== null && stat.uid !== uid) return null;

    const raw = fs.readFileSync(fd, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as ClaudeSessionRecord;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only fd.
      }
    }
  }
}

function sessionStartMatches(record: ClaudeSessionRecord, callerStart: string, callerStartMs: number): boolean {
  let checked = false;

  if (record.startedAt !== undefined && record.startedAt !== null) {
    if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt)) return false;
    if (Math.abs(record.startedAt - callerStartMs) > START_TIME_TOLERANCE_MS) return false;
    checked = true;
  }

  if (record.procStart !== undefined && record.procStart !== null) {
    if (typeof record.procStart !== "string" || !record.procStart.trim()) return false;
    if (!procStartMatches(record.procStart.trim(), callerStart, callerStartMs)) return false;
    checked = true;
  }

  return checked;
}

function procStartMatches(procStart: string, callerStart: string, callerStartMs: number): boolean {
  if (procStart === callerStart) return true;
  // Explicit timezone (ISO Z, numeric offset, GMT/UTC): compare strictly against that instant.
  if (/(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC|GMT)\b)$/i.test(procStart)) {
    const parsed = Date.parse(procStart);
    return Number.isFinite(parsed) && Math.abs(parsed - callerStartMs) <= START_TIME_TOLERANCE_MS;
  }
  // Claude Code writes `procStart` from `ps -o lstart=` in UTC without a zone suffix.
  const asUtc = Date.parse(`${procStart} UTC`);
  return Number.isFinite(asUtc) && Math.abs(asUtc - callerStartMs) <= START_TIME_TOLERANCE_MS;
}

function normalizeSocketPath(value: string, platform: NodeJS.Platform): string {
  if (platform === "win32" || value.toLowerCase().startsWith("\\\\.\\pipe\\")) {
    return value.toLowerCase();
  }
  try {
    return fs.realpathSync(value);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(value)), path.basename(value));
    } catch {
      return path.resolve(value);
    }
  }
}

function nonEmpty(value: string | undefined): string | null {
  return value && value.trim().length > 0 ? value.trim() : null;
}
