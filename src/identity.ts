import crypto from "node:crypto";
import { readProcessStartEvidence } from "./server-process-evidence.js";
import { commandExecutable, executableName } from "./executable-name.js";
import os from "node:os";
import path from "node:path";
import {
  findGrokSessionRecord,
  resolveGrokSessionLogPath
} from "./grok-session-store.js";
import {
  HARNESS_COMMAND_MAPPING,
  type HarnessCliHarness
} from "./harness-model.js";
import { resolveContextPath } from "./path-resolution.js";
import { sanitizeIdentityComponent } from "./identity-name.js";
import {
  createSystemProcessInspector,
  type ProcessInspection,
  type ProcessInspector
} from "./process-utils.js";
import { HUMAN_CHAT_SESSION_KIND, type ProcessMetadata, type SessionKind } from "./types.js";

export type { HarnessCliHarness } from "./harness-model.js";

export interface DerivedIdentity {
  agent_id: string;
  process_metadata: ProcessMetadata;
}

export interface DeriveHumanCliIdentityOptions {
  agentId?: string;
  username?: string;
  pid?: number;
  hostId?: string;
  inspector?: ProcessInspector;
  displayName?: string;
  sessionKind?: SessionKind;
}

export interface DeriveHarnessCliIdentityOptions {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  username?: string;
  parentPid?: number;
  hostId?: string;
  inspector?: ProcessInspector;
  displayName?: string;
  contextPath?: string;
  grokSessionLogPath?: string;
  now?: Date;
}

interface HarnessSignal {
  harness: HarnessCliHarness;
  sessionId: string | null;
  pidHint: number | null;
}

const HARNESS_CLI_EXPORT_ENV = "TT_HARNESS_EXPORT";
const HARNESS_CLI_AGENT_ID_ENV = "TT_HARNESS_AGENT_ID";

export function deriveHumanCliIdentity(
  options: DeriveHumanCliIdentityOptions = {}
): DerivedIdentity {
  const username = options.username ?? safeUsername();
  const displayName = options.displayName ?? username;
  const agentId =
    options.agentId ?? `human:${sanitizeIdentityComponent(username)}`;
  const sessionKind = options.sessionKind ?? "human_cli";
  // Guardians and chat observers are long-lived processes, so their exact pid
  // lets liveness reap a crashed session instead of waiting out presence TTL.
  const includesExactProcessIdentity =
    sessionKind === "human_guardian" || sessionKind === "human_chat";

  let hostId: string | null = null;
  let pid: number | null = null;
  let processStartedAt: string | null = null;

  if (includesExactProcessIdentity) {
    const inspector = options.inspector ?? createSystemProcessInspector();
    pid = options.pid ?? process.pid;
    const inspection = inspector.inspect(pid);
    hostId = options.hostId ?? os.hostname();
    processStartedAt = inspection?.startTime ?? null;
  }

  return {
    agent_id: agentId,
    process_metadata: {
      host_id: hostId,
      pid,
      process_started_at: processStartedAt,
      session_kind: sessionKind,
      display_name: displayName
    }
  };
}

/** Long-lived operator messages use the same observer identity in chat and the portal. */
export function createChatIdentity(agentId?: string): DerivedIdentity {
  const identity = deriveHumanCliIdentity({
    agentId,
    displayName: agentId?.replace(/^[^:]+:/, ""),
    sessionKind: HUMAN_CHAT_SESSION_KIND
  });
  return { ...identity, agent_id: `${identity.agent_id}:chat:${crypto.randomUUID().slice(0, 8)}` };
}

export function deriveHarnessCliIdentity(
  options: DeriveHarnessCliIdentityOptions = {}
): DerivedIdentity | null {
  const env = options.env ?? process.env;
  const inspector = options.inspector ?? createSystemProcessInspector();
  const exportedAgentId = nonEmpty(env[HARNESS_CLI_AGENT_ID_ENV]);
  const parentPid = options.parentPid ?? process.ppid;
  const hostId = options.hostId ?? os.hostname();
  const parentInspection = inspector.inspect(parentPid);

  if (exportedAgentId) {
    return {
      agent_id: options.agentId ?? exportedAgentId,
      process_metadata: {
        host_id: hostId,
        pid: parentPid,
        process_started_at: parentInspection?.startTime ?? null,
        session_kind: "harness_cli",
        display_name:
          options.displayName ?? deriveHarnessDisplayName(exportedAgentId)
      }
    };
  }

  let signal = detectHarnessSignal(env);

  if (!signal && !isHarnessCliExportEnabled(env)) {
    signal = detectGrokViaAncestry(parentPid, parentInspection, inspector);
    if (!signal) return null;
  }

  if (!signal) {
    signal = detectHarnessViaAncestry(parentPid, inspector);
  }

  if (!signal) return null;

  const processRef = resolveSignalProcessRef(
    signal,
    parentPid,
    parentInspection,
    inspector
  );
  const harnessRoot = findSignalHarnessRoot(signal, processRef,
    { pid: parentPid, inspection: parentInspection }, inspector,
    Boolean(env.TT_SERVER_ENDPOINT && env.TT_SERVER_TOKEN));
  const username = options.username ?? safeUsername();
  const sessionId = resolveHarnessSessionId(
    signal,
    env,
    harnessRoot,
    processRef.pid,
    processRef.inspection,
    username,
    hostId,
    inspector,
    {
      contextPath: options.contextPath,
      grokSessionLogPath: options.grokSessionLogPath,
      now: options.now
    }
  );

  const agentId =
    options.agentId ?? harnessAgentId(signal.harness, sessionId, hostId, username);
  const harnessProcess = harnessRoot ?? {
    pid: processRef.pid,
    startTime: processRef.inspection?.startTime ?? null
  };
  // The native sandbox may deny ps start-time inspection. An owned worker's
  // server recorded it before the handshake. Use that evidence only for
  // this already selected native PID, endpoint and delivery credential.
  if (!harnessProcess.startTime) harnessProcess.startTime = readProcessStartEvidence(env, signal.harness, harnessProcess.pid);

  return {
    agent_id: agentId,
    process_metadata: {
      host_id: hostId,
      pid: processRef.pid,
      process_started_at: processRef.inspection?.startTime ?? null,
      session_kind: "harness_cli",
      display_name: options.displayName ?? (signal.harness === "antigravity" ? "agy" : signal.harness),
      harness_name: signal.harness,
      harness_session_id: sessionId,
      harness_host_id: hostId,
      harness_pid: harnessProcess.pid,
      harness_process_started_at: harnessProcess.startTime,
      ...(signal.harness === "antigravity"
        ? {
            harness_surface: classifyAntigravitySurface(env, parentPid, inspector),
            exact_conversation_id: Boolean(nonEmpty(env.ANTIGRAVITY_CONVERSATION_ID))
          }
        : {})
    }
  };
}

function harnessAgentId(
  harness: HarnessCliHarness,
  sessionId: string,
  hostId: string,
  username: string
): string {
  const prefix = harness === "antigravity" ? "agy" : harness;
  return `${prefix}:${hashIdentityParts([
    harness,
    hostId,
    sessionId,
    sanitizeIdentityComponent(username)
  ])}`;
}

function resolveHarnessSessionId(
  signal: HarnessSignal,
  env: NodeJS.ProcessEnv,
  harnessRoot: { pid: number; startTime: string } | null,
  parentPid: number,
  parentInspection: ProcessInspection | null | undefined,
  username: string,
  hostId: string,
  inspector: ProcessInspector,
  options: {
    contextPath?: string;
    grokSessionLogPath?: string;
    now?: Date;
  } = {}
): string {
  if (signal.sessionId) return `harness:${signal.sessionId}`;

  if (signal.harness === "grok") {
    const grokSessionId = resolveGrokHookSessionId(
      env,
      harnessRoot,
      options
    );
    if (grokSessionId) {
      return `harness:${grokSessionId}`;
    }
  }

  if (harnessRoot) {
    return `pid:${harnessRoot.pid}@${harnessRoot.startTime}`;
  }

  const terminalId = resolveTerminalSessionId(env);
  if (terminalId) return terminalId;

  if (parentInspection?.startTime) {
    return `pid:${parentPid}@${parentInspection.startTime}`;
  }
  return `userhost:${sanitizeIdentityComponent(username)}@${hostId}`;
}

function findSignalHarnessRoot(
  signal: HarnessSignal,
  processRef: {
    pid: number;
    inspection: ProcessInspection | null | undefined;
  },
  callerRef: {
    pid: number;
    inspection: ProcessInspection | null | undefined;
  },
  inspector: ProcessInspector,
  managed = false
): { pid: number; startTime: string } | null {
  // An inherited CMUX_CLAUDE_PID names the outer session's process, so a
  // Claude anchor is taken from the caller's own ancestry first.
  return (signal.harness === "claude" && processRef.pid !== callerRef.pid
    ? findHarnessRootInAncestry(signal.harness, callerRef.pid, callerRef.inspection, inspector)
    : null) ?? findHarnessRootInAncestry(
    signal.harness,
    processRef.pid,
    processRef.inspection,
    inspector,
    10,
    managed
  );
}

// Walks the process ancestry (inclusive of startPid) looking for the outermost
// process whose command matches the named harness. Anchoring session id to
// that root keeps repeated CLI invocations stable through intermediate shells.
// Claude is anchored to the nearest match instead: a Claude started by another
// Claude session is its own session, and its shells and hooks are direct
// children of its own process.
export function findHarnessRootInAncestry(
  harness: HarnessCliHarness,
  startPid: number,
  startInspection: ProcessInspection | null | undefined,
  inspector: ProcessInspector,
  maxDepth = 10,
  preferNearest = false
): { pid: number; startTime: string } | null {
  const nearest = harness === "claude" || preferNearest;
  let result: { pid: number; startTime: string } | null = null;
  let currentPid: number | null | undefined = startPid;
  let currentInspection = startInspection;
  let childStartedAt: string | null = null;
  for (let i = 0; i < maxDepth; i++) {
    if (currentPid == null || currentPid <= 1) break;
    if (currentInspection === undefined) {
      currentInspection = inspector.inspect(currentPid);
    }
    if (!currentInspection) break;
    // Windows retains the original parent PID after its process exits. Do not
    // follow that PID into a newer, unrelated process after it has been reused.
    const startedAt = currentInspection.startTime;
    if (process.platform === "win32" && childStartedAt && startedAt &&
        /^\d{4}-\d\d-\d\dT/.test(childStartedAt) && /^\d{4}-\d\d-\d\dT/.test(startedAt) &&
        startedAt > childStartedAt) break;
    const label = deriveCommandLabel(currentInspection.command);
    if (
      HARNESS_COMMAND_MAPPING[label] === harness &&
      currentInspection.startTime
    ) {
      result = { pid: currentPid, startTime: currentInspection.startTime };
      // V2's private server is stable for the pane and owns both lifecycle
      // hooks and tool shells. The terminal client is only its parent.
      if (nearest || (harness === "opencode" && isOpencodeStdioServer(currentInspection.command))) break;
    }
    currentPid = currentInspection.ppid ?? null;
    childStartedAt = startedAt;
    currentInspection = undefined;
  }
  return result;
}

export function isOpencodeStdioServer(command: string | null): boolean {
  return command !== null && /^\s*(?:"[^"]+"|'[^']+'|\S+)\s+serve\s+--stdio(?:\s|$)/.test(command) &&
    deriveCommandLabel(command) === "opencode";
}

const TERMINAL_SESSION_ENV_VARS = [
  "ITERM_SESSION_ID",
  "CMUX_TAB_ID",
  "KITTY_WINDOW_ID",
  "WEZTERM_PANE",
  "TERMINATOR_UUID",
  "TMUX_PANE",
  "STY"
] as const;

function resolveTerminalSessionId(env: NodeJS.ProcessEnv): string | null {
  for (const key of TERMINAL_SESSION_ENV_VARS) {
    const value = env[key];
    if (value && value.trim().length > 0) {
      return `term:${key}=${value.trim()}`;
    }
  }
  return null;
}

function isHarnessCliExportEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = env[HARNESS_CLI_EXPORT_ENV];
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true";
}

function deriveHarnessDisplayName(agentId: string): string {
  const prefix = agentId.split(":")[0]?.trim();
  return prefix && prefix.length > 0 ? prefix : "harness";
}

/**
 * The harness this command runs under, from its environment or its process
 * ancestry, or null. Commands reserved for a human refuse to run inside one.
 * It is a guard against an agent acting as the operator by accident, not a
 * boundary against a same-user process that deliberately hides its origin.
 */
export function runningInsideHarness(
  env: NodeJS.ProcessEnv = process.env,
  parentPid: number = process.ppid,
  inspector: ProcessInspector = createSystemProcessInspector()
): string | null {
  const signal = detectHarnessSignal(env) ?? (nonEmpty(env[HARNESS_CLI_AGENT_ID_ENV]) ? { harness: "exported" } : null);
  if (signal) return signal.harness;
  return detectHarnessViaAncestry(parentPid, inspector)?.harness ?? null;
}

function detectHarnessViaAncestry(
  pid: number,
  inspector: ProcessInspector,
  maxDepth = 10
): HarnessSignal | null {
  let currentPid: number | null = pid;
  for (let i = 0; i < maxDepth; i++) {
    if (currentPid === null || currentPid === 0 || currentPid === 1) break;
    const inspection = inspector.inspect(currentPid);
    if (!inspection) break;

    const label = deriveCommandLabel(inspection.command);
    const harness = HARNESS_COMMAND_MAPPING[label];
    if (harness) {
      return {
        harness,
        sessionId:
          harness === "grok"
            ? null
            : `pid:${inspection.pid}@${inspection.startTime}`,
        pidHint: null
      };
    }

    currentPid = inspection.ppid;
  }
  return null;
}

function detectHarnessSignal(env: NodeJS.ProcessEnv): HarnessSignal | null {
  if (env.CLAUDECODE === "1") {
    return {
      harness: "claude",
      sessionId: nonEmpty(env.CLAUDE_CODE_SESSION_ID),
      pidHint: parsePositiveInteger(env.CMUX_CLAUDE_PID)
    };
  }
  if (env.CODEX_MANAGED_BY_NPM === "1" || nonEmpty(env.CODEX_THREAD_ID)) {
    return {
      harness: "codex",
      sessionId: nonEmpty(env.CODEX_THREAD_ID),
      pidHint: null
    };
  }
  if (
    env.ANTIGRAVITY_AGENT === "1" ||
    nonEmpty(env.ANTIGRAVITY_CONVERSATION_ID) ||
    nonEmpty(env.ANTIGRAVITY_TRAJECTORY_ID)
  ) {
    return {
      harness: "antigravity",
      sessionId:
        nonEmpty(env.ANTIGRAVITY_CONVERSATION_ID) ??
        nonEmpty(env.ANTIGRAVITY_TRAJECTORY_ID),
      pidHint: null
    };
  }
  if (env.OPENCODE === "1") {
    return {
      harness: "opencode",
      sessionId: nonEmpty(env.OPENCODE_SESSION_ID) ?? nonEmpty(env.OPENCODE_RUN_ID) ?? nonEmpty(env.OPENCODE_PID),
      pidHint: null
    };
  }
  // GROK_AGENT is the marker; GROK_SESSION_ID alone is not. Grok exports both
  // into tool children, and a nested harness inherits them, so the session id
  // only names the session once GROK_AGENT (or ancestry) has established grok.
  if (env.GROK_AGENT === "1") {
    return {
      harness: "grok",
      sessionId: nonEmpty(env.GROK_SESSION_ID),
      pidHint: null
    };
  }
  const cmuxHarness = resolveCmuxLaunchHarness(env);
  if (cmuxHarness) {
    return {
      harness: cmuxHarness,
      sessionId: null,
      pidHint: null
    };
  }
  return null;
}

function detectGrokViaAncestry(
  parentPid: number,
  parentInspection: ProcessInspection | null | undefined,
  inspector: ProcessInspector
): HarnessSignal | null {
  const grokRoot = findHarnessRootInAncestry(
    "grok",
    parentPid,
    parentInspection,
    inspector,
    20
  );
  return grokRoot
    ? { harness: "grok", sessionId: null, pidHint: null }
    : null;
}

function resolveGrokHookSessionId(
  env: NodeJS.ProcessEnv,
  harnessRoot: { pid: number; startTime: string } | null,
  options: {
    contextPath?: string;
    grokSessionLogPath?: string;
    now?: Date;
  }
): string | null {
  // Only reached once grok is the established harness, so the exported session
  // id is authoritative and beats the recorded hook history.
  const exported = nonEmpty(env.GROK_SESSION_ID);
  if (exported) return exported;

  const workspaceRoot = resolveGrokWorkspaceRoot(env, options.contextPath);
  const record = findGrokSessionRecord({
    logPath:
      options.grokSessionLogPath ??
      resolveGrokSessionLogPath({ env }),
    workspaceRoot,
    grokPid: harnessRoot?.pid ?? null,
    grokProcessStartedAt: harnessRoot?.startTime ?? null,
    now: options.now
  });
  return record?.grok_session_id ?? null;
}

function resolveGrokWorkspaceRoot(
  env: NodeJS.ProcessEnv,
  contextPath: string | undefined
): string | null {
  const explicit =
    nonEmpty(env.GROK_WORKSPACE_ROOT) ??
    nonEmpty(env.CLAUDE_PROJECT_DIR);
  if (explicit) return path.resolve(explicit);

  const candidate = contextPath ?? nonEmpty(env.PWD) ?? process.cwd();
  try {
    return resolveContextPath(candidate).workspace_root;
  } catch {
    return path.resolve(candidate);
  }
}

function resolveCmuxLaunchHarness(env: NodeJS.ProcessEnv): HarnessCliHarness | null {
  const launchKind = normalizeEnvValue(env.CMUX_AGENT_LAUNCH_KIND);
  return launchKind ? HARNESS_COMMAND_MAPPING[launchKind] ?? null : null;
}

function resolveSignalProcessRef(
  signal: HarnessSignal,
  fallbackPid: number,
  fallbackInspection: ProcessInspection | null | undefined,
  inspector: ProcessInspector
): {
  pid: number;
  inspection: ProcessInspection | null | undefined;
} {
  if (signal.pidHint && signal.pidHint !== fallbackPid) {
    const hintedInspection = inspector.inspect(signal.pidHint);
    if (hintedInspection?.startTime) {
      return {
        pid: signal.pidHint,
        inspection: hintedInspection
      };
    }
  }

  return {
    pid: fallbackPid,
    inspection: fallbackInspection
  };
}

export type AntigravitySurfaceKind = "desktop" | "ide" | "cli" | "managed" | "unknown";

function extractExecutablePath(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  // macOS app bundles may contain spaces in the .app folder name itself
  // (e.g. "/Applications/Antigravity IDE.app/Contents/..."), never across
  // earlier path segments or shell arguments.
  const appMatch = /^((?:\/[^\s/]+)*\/[^/\s][^/]*\.app\/Contents\/[^\s]+)/i.exec(trimmed);
  if (appMatch) return appMatch[1]!;
  return trimmed.split(/\s+/, 1)[0] ?? "";
}

/**
 * Classifies whether the current process is running inside Antigravity Desktop
 * (distinct from Antigravity IDE, agy CLI, or a server-managed worker).
 * Checks the nearest matching actual executable in ancestry (never arbitrary
 * shell arguments), so a nested `agy` CLI/ACP process under Desktop is classified
 * as `cli` and a shell mentioning `Antigravity.app` in argv is `unknown`.
 */
export function classifyAntigravitySurface(
  env: NodeJS.ProcessEnv = process.env,
  parentPid: number = process.ppid,
  inspector: ProcessInspector = createSystemProcessInspector()
): AntigravitySurfaceKind {
  if (env.TT_SERVER_ENDPOINT?.trim() && env.TT_SERVER_TOKEN?.trim()) return "managed";
  let currentPid: number | null = parentPid;
  const visited = new Set<number>();
  for (let hop = 0; hop < 20 && currentPid && currentPid > 1 && !visited.has(currentPid); hop += 1) {
    visited.add(currentPid);
    const info = inspector.inspect(currentPid);
    if (!info) break;
    const cmd = info.command ?? "";
    const exe = extractExecutablePath(cmd).toLowerCase();
    const base = path.basename(exe);
    const lowerCmd = cmd.toLowerCase();

    if (
      exe.includes("antigravity ide.app/contents/") ||
      (base === "language_server" && /--app_data_dir\s+antigravity-ide(?:\s|$)/.test(lowerCmd))
    ) {
      return "ide";
    }
    if (
      base === "agy" ||
      exe.includes(".gemini/antigravity-cli/") ||
      (base === "language_server" && /--app_data_dir\s+antigravity-cli(?:\s|$)/.test(lowerCmd))
    ) {
      return "cli";
    }
    if (
      exe.includes("antigravity.app/contents/") ||
      (base === "language_server" &&
        (/--app_data_dir\s+antigravity(?:\s|$)/.test(lowerCmd) ||
          (lowerCmd.includes("--override_ide_name antigravity") && lowerCmd.includes("--subclient_type hub"))))
    ) {
      return "desktop";
    }
    currentPid = info.ppid && info.ppid !== currentPid ? info.ppid : null;
  }
  return "unknown";
}

function parsePositiveInteger(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value.trim())) {
    return null;
  }

  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function nonEmpty(value: string | undefined): string | null {
  return value && value.trim().length > 0 ? value : null;
}

function normalizeEnvValue(value: string | undefined): string | null {
  const nonBlank = nonEmpty(value);
  return nonBlank ? nonBlank.toLowerCase() : null;
}

export function deriveCommandLabel(command: string | null): string {
  if (!command) {
    return "harness";
  }

  const trimmed = command.trim();
  // macOS Claude Desktop runs its bundled Claude Code binary under "Library/Application Support/Claude/.../claude.app/Contents/MacOS/claude".
  if (
    /^(?:\/[^\s/]+)*\/Library\/Application Support\/Claude\/[^\s]+\/claude\.app\/Contents\/MacOS\/claude(?:\s|$)/i.test(trimmed) ||
    /^\/[^\s]+\/claude\.app\/Contents\/MacOS\/claude(?:\s|$)/i.test(trimmed)
  ) {
    return "claude";
  }
  const token = process.platform === "win32" ? commandExecutable(command) : trimmed.split(/\s+/)[0] ?? "";
  // The native installer's claude symlink resolves to a version-named binary.
  // Process inspection sees that path when the server runs it directly.
  if (/^\/[^\s]+\/claude\/versions\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(token)) return "claude";
  const basename = executableName(token).replace(/\.(exe|cmd|bat)$/i, "");
  // The Grok installer stores a versioned native download behind the grok link.
  if (/^grok-\d+\.\d+\.\d+(?:-[\w.]+)?-(?:macos|linux|windows)-(?:aarch64|arm64|x86_64|x64)$/.test(basename)) return "grok";
  if (basename === ".opencode") return "opencode";
  const sanitized = sanitizeIdentityComponent(basename);
  return sanitized || "harness";
}

function safeUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? process.env.LOGNAME ?? "user";
  }
}


function hashIdentityParts(parts: string[]): string {
  return crypto
    .createHash("sha256")
    .update(parts.join("\0"))
    .digest("hex")
    .slice(0, 8);
}
