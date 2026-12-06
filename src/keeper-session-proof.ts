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
  /** Anchored profile root recorded when the inbox was registered or operator-approved; null for legacy rows. */
  expected_proof_root?: string | null;
}

export type KeeperSessionProofVerifier = (input: KeeperSessionProofInput) => boolean;
export type KeeperProofRootCapturer = (input: Omit<KeeperSessionProofInput, "expected_proof_root">) => string | null;

export interface KeeperSessionProofOptions {
  /** Trusted service-configured Claude profile directory (when explicitly provided by a trusted service/test). */
  claudeConfigDir?: string;
  /** Process environment, inspected only to capture initial anchor or reject conflicting caller overrides. */
  env?: NodeJS.ProcessEnv;
  /** OS-authoritative home directory (defaults to os.userInfo().homedir, never process.env.HOME). */
  passwdHomeDir?: string | null;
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
 * Anchored native session ownership proof for keeper in-place reattach.
 *
 * On the CLI path, TalkingStickService runs in the caller's user process under the
 * same-user trust model. To prevent a reattaching caller from choosing its own
 * evidence directory via CLAUDE_CONFIG_DIR or HOME, proof lookup is strictly anchored:
 *
 * - `claude_inbox`:
 *   1. Proof directory is resolved ONLY from:
 *      (a) explicit trusted service configuration (`options.claudeConfigDir`), else
 *      (b) `existing.proof_root` captured when the inbox was registered or operator-approved, else
 *      (c) for legacy pre-migration rows (`proof_root IS NULL`), strictly the OS passwd home
 *          `${os.userInfo().homedir}/.claude` with no `CLAUDE_CONFIG_DIR` or conflicting `HOME`.
 *      If no anchor can be established, or if the caller's `CLAUDE_CONFIG_DIR` conflicts with
 *      the anchored root, verification returns `false` (fails closed into operator approval).
 *   2. Reads `<proofRoot>/sessions/<pid>.json` with `lstat` + `O_NOFOLLOW` + `fstat`:
 *      regular non-symlink file `<= 64 KiB`, same OS UID as the current user (on POSIX),
 *      inside a same-UID `proofRoot`.
 *   3. Cross-checks `record.pid`, `record.sessionId`, normalized `record.messagingSocketPath`,
 *      and `record.startedAt` / `record.procStart` (within +-30s of OS `process_started_at`).
 *   4. Corroborates via OS `ProcessInspector.inspect(pid)` that the live process has the exact
 *      `startTime` and a Claude command label (corroborating check, not cryptographic attestation).
 * - `codex_queue` and any other transport without a PID<->session record:
 *   unconditionally returns `false` (fails closed into the existing operator-approval flow).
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
      // Codex and other transports lack a PID<->session record; fail closed.
      return false;
    }
    const proofRoot = resolveAnchoredProofRootForReattach(input.expected_proof_root ?? null, { ...options, platform });
    if (!proofRoot) return false;
    return verifyClaudeInboxSessionProofInRoot(input, proofRoot, { ...options, platform, inspector });
  };
}

/**
 * Captures and verifies the Claude profile root at initial registration or operator-approved
 * takeover so later reattaches cannot switch evidence directories via env overrides.
 * Returns null if no verifiable session record exists at registration time (leaving the row
 * unanchored so reattach only trusts the OS default profile or fails closed to operator approval).
 */
export function createDefaultKeeperProofRootCapturer(
  options: KeeperSessionProofOptions = {}
): KeeperProofRootCapturer {
  const platform = options.platform ?? process.platform;
  const inspector =
    options.inspector ??
    createSystemProcessInspector({
      platform,
      cacheTtlMs: platform === "win32" ? 5_000 : 1_000,
      canRefresh: options.canRefresh
    });

  return (input: Omit<KeeperSessionProofInput, "expected_proof_root">): string | null => {
    if (input.transport !== "claude_inbox") return null;
    const env = options.env ?? process.env;
    const passwdHome = options.passwdHomeDir !== undefined ? options.passwdHomeDir : osPasswdHomeDir();
    const candidate =
      nonEmpty(options.claudeConfigDir) ??
      nonEmpty(env.CLAUDE_CONFIG_DIR) ??
      (passwdHome ? path.join(passwdHome, ".claude") : null);
    if (!candidate) return null;
    const canonical = canonicalExistingDir(candidate);
    if (!canonical) return null;
    return verifyClaudeInboxSessionProofInRoot(input, canonical, { ...options, platform, inspector })
      ? canonical
      : null;
  };
}

export interface KeeperAnchorAncestryInput {
  /** The process the stored keeper inbox is anchored to. */
  ancestor_pid: number;
  ancestor_started_at: string;
  /** The harness process the caller resolves to now. */
  pid: number;
  process_started_at: string;
}

export type KeeperAnchorAncestryChecker = (input: KeeperAnchorAncestryInput) => boolean;

const MAX_ANCHOR_ANCESTRY_DEPTH = 16;

/**
 * Tells whether a stored keeper anchor is a live Claude process above the caller's own
 * harness process.
 *
 * Earlier versions resolved a Claude Desktop session to the desktop app process, because the
 * bundled session binary was not recognised as Claude. Inboxes registered then are anchored
 * one or more levels above the process the same session resolves to now. This check lets the
 * service recognise that case from OS process inspection alone: both processes must be live
 * with the exact recorded start times, the stored one must itself be a Claude process, and it
 * must be reached by walking parent links up from the caller. Anything else returns false.
 */
export function createDefaultKeeperAnchorAncestryChecker(
  options: Pick<KeeperSessionProofOptions, "platform" | "inspector" | "canRefresh"> = {}
): KeeperAnchorAncestryChecker {
  const platform = options.platform ?? process.platform;
  const inspector =
    options.inspector ??
    createSystemProcessInspector({
      platform,
      cacheTtlMs: platform === "win32" ? 5_000 : 1_000,
      canRefresh: options.canRefresh
    });

  return (input: KeeperAnchorAncestryInput): boolean => {
    const ancestorStart = input.ancestor_started_at.trim();
    const callerStart = input.process_started_at.trim();
    if (!ancestorStart || !callerStart) return false;
    if (!Number.isSafeInteger(input.pid) || input.pid <= 1) return false;
    if (!Number.isSafeInteger(input.ancestor_pid) || input.ancestor_pid <= 1) return false;
    if (input.pid === input.ancestor_pid) return false;

    const caller = inspector.inspect(input.pid);
    if (!caller?.startTime || caller.startTime.trim() !== callerStart) return false;

    const seen = new Set<number>([input.pid]);
    let parent = caller.ppid;
    for (let depth = 0; depth < MAX_ANCHOR_ANCESTRY_DEPTH; depth += 1) {
      if (parent === null || !Number.isSafeInteger(parent) || parent <= 1 || seen.has(parent)) return false;
      seen.add(parent);
      const inspected = inspector.inspect(parent);
      if (!inspected) return false;
      if (parent === input.ancestor_pid) {
        return (
          inspected.startTime?.trim() === ancestorStart &&
          HARNESS_COMMAND_MAPPING[deriveCommandLabel(inspected.command)] === "claude"
        );
      }
      parent = inspected.ppid;
    }
    return false;
  };
}

function resolveAnchoredProofRootForReattach(
  expectedProofRoot: string | null,
  options: KeeperSessionProofOptions & { platform: NodeJS.Platform }
): string | null {
  const env = options.env ?? process.env;
  const callerConfigDir = nonEmpty(env.CLAUDE_CONFIG_DIR);
  const callerConfigCanonical = callerConfigDir ? canonicalExistingDir(callerConfigDir) : null;

  // 1. Explicit trusted service configuration (e.g. daemon/test injection).
  const configured = nonEmpty(options.claudeConfigDir);
  if (configured) {
    const trusted = canonicalExistingDir(configured);
    if (!trusted) return null;
    if (expectedProofRoot) {
      const anchored = canonicalExistingDir(expectedProofRoot);
      if (!anchored || anchored !== trusted) return null;
    }
    if (callerConfigDir && callerConfigCanonical !== trusted) return null;
    return trusted;
  }

  // 2. Previously anchored profile persisted on the existing keeper inbox.
  if (expectedProofRoot) {
    const anchored = canonicalExistingDir(expectedProofRoot);
    if (!anchored) return null;
    if (callerConfigDir && callerConfigCanonical !== anchored) return null;
    return anchored;
  }

  // 3. Legacy pre-migration row (proof_root IS NULL): never accept a caller-supplied
  //    CLAUDE_CONFIG_DIR or spoofed HOME; anchor strictly to OS passwd homedir/.claude.
  if (callerConfigDir) return null;
  const passwdHome = options.passwdHomeDir !== undefined ? options.passwdHomeDir : osPasswdHomeDir();
  if (!passwdHome) return null;
  const passwdHomeCanonical = canonicalExistingDir(passwdHome);
  if (!passwdHomeCanonical) return null;
  if (options.platform !== "win32") {
    const callerHome = nonEmpty(env.HOME);
    if (callerHome && canonicalExistingDir(callerHome) !== passwdHomeCanonical) return null;
  }
  return canonicalExistingDir(path.join(passwdHomeCanonical, ".claude"));
}

function verifyClaudeInboxSessionProofInRoot(
  input: Omit<KeeperSessionProofInput, "expected_proof_root">,
  proofRoot: string,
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

  // 1. Corroborating OS process inspection: live Claude process with exact matching startTime.
  const inspected = options.inspector.inspect(input.pid);
  if (!inspected?.startTime || inspected.startTime.trim() !== callerStart) return false;
  if (HARNESS_COMMAND_MAPPING[deriveCommandLabel(inspected.command)] !== "claude") return false;

  // 2. Verify anchored proof root ownership and safely read <proofRoot>/sessions/<pid>.json.
  if (!isOwnedDirectory(proofRoot, options.platform, options.getuid)) return false;
  const sessionFile = path.join(proofRoot, "sessions", `${input.pid}.json`);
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

function resolvePosixUid(platform: NodeJS.Platform, getuid?: () => number): number | null {
  if (platform === "win32") return null;
  if (getuid) return getuid();
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function isOwnedDirectory(dirPath: string, platform: NodeJS.Platform, getuid?: () => number): boolean {
  const uid = resolvePosixUid(platform, getuid);
  if (platform !== "win32" && uid === null) return false;
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    if (uid !== null && stat.uid !== uid) return false;
    return true;
  } catch {
    return false;
  }
}

function readSafeClaudeSessionRecord(
  filePath: string,
  platform: NodeJS.Platform,
  getuid?: () => number
): ClaudeSessionRecord | null {
  const uid = resolvePosixUid(platform, getuid);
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

function osPasswdHomeDir(): string | null {
  try {
    return nonEmpty(os.userInfo().homedir);
  } catch {
    return null;
  }
}

function canonicalExistingDir(dirPath: string): string | null {
  try {
    const resolved = fs.realpathSync(dirPath);
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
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
