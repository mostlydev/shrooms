import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { isAntigravitySandboxError, resolveDatabasePath } from "./db.js";
import { classifyAntigravitySurface, type AntigravitySurfaceKind, type DerivedIdentity } from "./identity.js";
import type { NativeWakeResult } from "./native-wake.js";
import { createSystemProcessInspector, type ProcessInspector } from "./process-utils.js";
import { openSqlite } from "./sqlite.js";

// Antigravity Desktop sidecar bridge. Runs as an App-hosted sidecar (via a
// hidden `tt antigravity-sidecar` subcommand) so Antigravity Desktop supplies
// ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN, and agentapi.
//
// Security boundaries:
// - Never uses SidecarApp.run() or exposes arbitrary send-message/new-conversation routes.
// - Never uses `--as-user` (normal agent messages only).
// - Never accepts caller-supplied destinations or message bodies: always
//   resolves the approved conversation ID read-only from Shrooms SQLite and
//   constructs fixed, content-free hints or DB-backed registration challenges.
// - Never edits ~/.gemini/config/config.json or enables itself.

export const ANTIGRAVITY_SIDECAR_ID = "shrooms-keeper";
const DESCRIPTOR_FILE = "bridge.json";
const MAX_UNIX_SOCKET_BYTES = 96;
const MAX_REQUEST_BYTES = 4096;
const AGENTAPI_TIMEOUT_MS = 10_000;
const SIDECAR_CLIENT_TIMEOUT_MS = 12_000;
const SIDECAR_PING_TIMEOUT_MS = 1_000;

export interface AntigravitySidecarDescriptor {
  version: 1;
  instance_id: string;
  pid: number;
  process_started_at: string;
  socket_path: string;
  data_dir: string;
  started_at: string;
}

export type AntigravityDeliveryState = "reachable" | "catch_up_only" | "not_enabled";

export interface AgentApiRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  spawnErrorCode?: string;
  timedOut?: boolean;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
}

export type AgentApiRunner = (args: string[], options?: { timeoutMs?: number }) => Promise<AgentApiRunResult>;

export function antigravitySidecarDir(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.TT_ANTIGRAVITY_SIDECAR_DIR?.trim();
  return override ? path.resolve(override) : path.join(path.resolve(dataDir), "antigravity-sidecar");
}

export function antigravitySidecarDescriptorPath(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(antigravitySidecarDir(dataDir, env), DESCRIPTOR_FILE);
}

export function antigravitySidecarSocketPath(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  instanceId?: string
): string {
  const dir = antigravitySidecarDir(dataDir, env);
  const suffix = instanceId ? `-${instanceId.slice(0, 12)}` : "";
  const direct = path.join(dir, `ag${suffix}.sock`);
  if (process.platform === "win32" || Buffer.byteLength(direct) <= MAX_UNIX_SOCKET_BYTES) {
    return direct;
  }
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), `tt-ag-${hash}${suffix.slice(0, 9)}.sock`);
}

export function antigravitySidecarManifestPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".gemini", "config", "sidecars", ANTIGRAVITY_SIDECAR_ID, "sidecar.json");
}

export function antigravitySidecarManifestInstalled(homeDir: string = os.homedir()): boolean {
  return fs.existsSync(antigravitySidecarManifestPath(homeDir));
}

/** Read-only check of whether the user enabled the sidecar in Antigravity Desktop. Never writes config.json. */
export function antigravitySidecarEnabledInConfig(homeDir: string = os.homedir()): boolean {
  const configPath = path.join(homeDir, ".gemini", "config", "config.json");
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as { sidecars?: Record<string, { enabled?: unknown }> };
    return parsed?.sidecars?.[ANTIGRAVITY_SIDECAR_ID]?.enabled === true;
  } catch {
    return false;
  }
}

export function buildAntigravitySidecarManifest(input: {
  command: string;
  args: string[];
  dataDir?: string;
}): Record<string, unknown> {
  return {
    display_name: "Shrooms Keeper",
    description:
      "Delivers fixed, content-free Shrooms keeper inbox hints to registered Antigravity Desktop keeper chats.",
    command: input.command,
    args: input.args,
    restart_policy: "always",
    ...(input.dataDir ? { env: { TALKING_STICK_DATA_DIR: input.dataDir } } : {})
  };
}

/**
 * Writes ~/.gemini/config/sidecars/shrooms-keeper/sidecar.json only.
 * Never edits ~/.gemini/config/config.json or enables the sidecar automatically.
 */
export function installAntigravitySidecarManifest(input: {
  command: string;
  args: string[];
  dataDir?: string;
  homeDir?: string;
}): { path: string; manifest: Record<string, unknown> } {
  const manifestPath = antigravitySidecarManifestPath(input.homeDir);
  const manifest = buildAntigravitySidecarManifest(input);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true, mode: 0o700 });
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + "\n", 0o600);
  return { path: manifestPath, manifest };
}

export function formatAntigravityKeeperHint(alias: string): string {
  const clean = alias.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return `[talking-stick] Keeper ${clean}: messages waiting. Run: rooms keeper inbox --json`;
}

export function formatAntigravityChallengeMessage(alias: string, code: string): string {
  const cleanAlias = alias.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  const cleanCode = code.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  return `[talking-stick] Keeper registration verification for ${cleanAlias}. Run in this chat's shell: rooms keeper register ${cleanAlias} --verify ${cleanCode}`;
}

export function hasAntigravitySidecarRuntimeEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.ANTIGRAVITY_LS_ADDRESS?.trim() && env.ANTIGRAVITY_CSRF_TOKEN?.trim());
}

export function createAgentApiRunner(env: NodeJS.ProcessEnv = process.env): AgentApiRunner {
  return (args, options = {}) =>
    new Promise((resolve) => {
      if (!hasAntigravitySidecarRuntimeEnv(env)) {
        resolve({
          ok: false,
          stdout: "",
          stderr: "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not set",
          spawnErrorCode: "ENOENT"
        });
        return;
      }
      const exe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
      const file = exe || "agentapi";
      const execArgs = exe ? ["agentapi", ...args] : args;
      const child = execFile(
        file,
        execArgs,
        {
          encoding: "utf8",
          timeout: options.timeoutMs ?? AGENTAPI_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024,
          windowsHide: true,
          env
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 });
            return;
          }
          const code = (error as NodeJS.ErrnoException).code;
          if (typeof code === "string" && ["ENOENT", "EACCES", "EPERM"].includes(code)) {
            resolve({ ok: false, stdout: stdout ?? "", stderr: stderr ?? "", spawnErrorCode: code });
            return;
          }
          resolve({
            ok: false,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            timedOut: Boolean(error.killed || error.signal),
            exitCode: typeof error.code === "number" ? error.code : null,
            signal: error.signal ?? null
          });
        }
      );
      child.stdin?.end();
    });
}

export function readAntigravitySidecarDescriptor(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env
): AntigravitySidecarDescriptor | null {
  const file = antigravitySidecarDescriptorPath(dataDir, env);
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<AntigravitySidecarDescriptor>;
    if (
      parsed.version !== 1 ||
      typeof parsed.instance_id !== "string" ||
      !parsed.instance_id.trim() ||
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 1 ||
      typeof parsed.process_started_at !== "string" ||
      !parsed.process_started_at.trim() ||
      typeof parsed.socket_path !== "string" ||
      !parsed.socket_path.trim() ||
      typeof parsed.data_dir !== "string" ||
      path.resolve(parsed.data_dir) !== path.resolve(dataDir)
    ) {
      return null;
    }
    return parsed as AntigravitySidecarDescriptor;
  } catch {
    return null;
  }
}

/**
 * Fast synchronous check for whether the sidecar bridge descriptor points to a
 * live process and existing socket for this dataDir.
 */
export function isAntigravitySidecarLiveSync(
  dataDir: string,
  options: { env?: NodeJS.ProcessEnv; inspector?: ProcessInspector } = {}
): boolean {
  const env = options.env ?? process.env;
  const descriptor = readAntigravitySidecarDescriptor(dataDir, env);
  if (!descriptor) return false;
  if (!fs.existsSync(descriptor.socket_path)) return false;
  const inspector = options.inspector ?? createSystemProcessInspector();
  const inspection = inspector.inspect(descriptor.pid);
  if (!inspection) return false;
  if (inspection.startTime && inspection.startTime.trim() !== descriptor.process_started_at.trim()) {
    return false;
  }
  return true;
}

export function resolveAntigravityDeliveryState(input: {
  processAlive: boolean;
  sidecarLive: boolean;
  manifestInstalled?: boolean;
  enabledInConfig?: boolean;
}): AntigravityDeliveryState {
  if (input.processAlive && input.sidecarLive) return "reachable";
  if (input.manifestInstalled === false || input.enabledInConfig === false) return "not_enabled";
  return "catch_up_only";
}

type SidecarRequest =
  | { type: "ping" }
  | { type: "challenge"; challenge_id: string; conversation_id: string; expected_instance_id?: string }
  | { type: "notify"; alias: string; inbox_id: string; expected_instance_id?: string };

type SidecarResponse =
  | { ok: true; instance_id: string; pid?: number; process_started_at?: string; outcome?: "queued" }
  | { ok: false; instance_id?: string; outcome: "failed" | "ambiguous"; error: string; detail?: string };

export interface AntigravitySidecarHandle {
  instanceId: string;
  socketPath: string;
  descriptorPath: string;
  close(): Promise<void>;
}

export interface StartAntigravitySidecarOptions {
  dataDir: string;
  hostId?: string;
  env?: NodeJS.ProcessEnv;
  inspector?: ProcessInspector;
  agentapi?: AgentApiRunner;
  now?: () => Date;
  onReady?: () => void | Promise<void>;
}

function mapAgentApiError(result: AgentApiRunResult, defaultError: string): { outcome: "failed" | "ambiguous"; error: string; detail?: string } {
  if (result.spawnErrorCode) {
    return {
      outcome: "failed",
      error: "antigravity_agentapi_unavailable",
      detail: `spawn:${result.spawnErrorCode}`
    };
  }
  if (result.timedOut) {
    return {
      outcome: "ambiguous",
      error: "antigravity_send_timeout",
      detail: `signal:${result.signal ?? "SIGKILL"}`
    };
  }
  return {
    outcome: "ambiguous",
    error: defaultError,
    detail: `exit:${String(result.exitCode ?? "unknown")}`
  };
}

export async function startAntigravitySidecar(options: StartAntigravitySidecarOptions): Promise<AntigravitySidecarHandle> {
  const env = options.env ?? process.env;
  const dataDir = path.resolve(options.dataDir);
  const hostId = options.hostId ?? os.hostname();
  const now = options.now ?? (() => new Date());
  const runner = options.agentapi ?? createAgentApiRunner(env);
  if (!options.agentapi && !hasAntigravitySidecarRuntimeEnv(env)) {
    throw new Error("tt antigravity-sidecar must run inside Antigravity Desktop (ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are unset).");
  }

  const dir = antigravitySidecarDir(dataDir, env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort on non-POSIX */
  }

  const instanceId = randomBytes(16).toString("hex");
  const socketPath = antigravitySidecarSocketPath(dataDir, env, instanceId);
  const descriptorPath = antigravitySidecarDescriptorPath(dataDir, env);
  const inspector = options.inspector ?? createSystemProcessInspector();
  const selfInfo = inspector.inspect(process.pid);
  const processStartedAt = selfInfo?.startTime?.trim() || now().toISOString();
  const reservedChallenges = new Set<string>();

  const readActiveChallenge = (dbPath: string, challengeId: string, conversationId: string) => {
    const db = openSqlite(dbPath, { readonly: true, timeout: 1_000 });
    try {
      return db
        .prepare<[string, string, string, string], { alias: string; code: string; conversation_id: string }>(
          `SELECT alias, code, conversation_id FROM keeper_registration_challenges
           WHERE challenge_id = ? AND conversation_id = ? AND host_id = ?
             AND used_at IS NULL AND dispatched_at IS NULL AND expires_at > ?`
        )
        .get(challengeId, conversationId, hostId, now().toISOString());
    } finally {
      db.close();
    }
  };

  const claimChallengeForDispatch = (dbPath: string, challengeId: string, conversationId: string, expectedAlias: string, expectedCode: string): boolean => {
    const db = openSqlite(dbPath, { timeout: 1_000 });
    try {
      const result = db
        .prepare<[string, string, string, string, string, string, string]>(
          `UPDATE keeper_registration_challenges
           SET dispatched_at = ?
           WHERE challenge_id = ? AND conversation_id = ? AND host_id = ?
             AND alias = ? AND code = ?
             AND used_at IS NULL AND dispatched_at IS NULL AND expires_at > ?`
        )
        .run(now().toISOString(), challengeId, conversationId, hostId, expectedAlias, expectedCode, now().toISOString());
      return result.changes === 1;
    } finally {
      db.close();
    }
  };

  const handleRequest = async (req: SidecarRequest): Promise<SidecarResponse> => {
    if (req.type === "ping") {
      return { ok: true, instance_id: instanceId, pid: process.pid, process_started_at: processStartedAt };
    }

    if (req.expected_instance_id && req.expected_instance_id !== instanceId) {
      return { ok: false, instance_id: instanceId, outcome: "failed", error: "antigravity_sidecar_restarted" };
    }

    const dbPath = resolveDatabasePath({ dataDir });
    if (!fs.existsSync(dbPath)) {
      return { ok: false, instance_id: instanceId, outcome: "failed", error: "database_not_found" };
    }

    if (req.type === "challenge") {
      const challengeId = typeof req.challenge_id === "string" ? req.challenge_id.trim() : "";
      const conversationId = typeof req.conversation_id === "string" ? req.conversation_id.trim() : "";
      if (!challengeId || !conversationId) {
        return { ok: false, instance_id: instanceId, outcome: "failed", error: "invalid_request" };
      }
      if (reservedChallenges.has(challengeId)) {
        return { ok: false, instance_id: instanceId, outcome: "failed", error: "challenge_already_dispatched" };
      }
      const initialRow = readActiveChallenge(dbPath, challengeId, conversationId);
      if (!initialRow) {
        return { ok: false, instance_id: instanceId, outcome: "failed", error: "challenge_not_found" };
      }
      reservedChallenges.add(challengeId);
      let dispatched = false;
      try {
        const meta = await runner(["get-conversation-metadata", initialRow.conversation_id], { timeoutMs: AGENTAPI_TIMEOUT_MS });
        if (!meta.ok) {
          return {
            ok: false,
            instance_id: instanceId,
            outcome: "failed",
            error: meta.spawnErrorCode ? "antigravity_agentapi_unavailable" : "antigravity_conversation_not_found",
            detail: meta.spawnErrorCode ? `spawn:${meta.spawnErrorCode}` : `exit:${String(meta.exitCode ?? "unknown")}`
          };
        }
        // Atomically persist dispatched_at BEFORE launching agentapi send-message so a
        // sidecar restart or concurrent request can never replay a possibly-sent challenge.
        const claimed = claimChallengeForDispatch(dbPath, challengeId, conversationId, initialRow.alias, initialRow.code);
        if (!claimed) {
          return { ok: false, instance_id: instanceId, outcome: "failed", error: "challenge_not_found" };
        }
        dispatched = true;
        const text = formatAntigravityChallengeMessage(initialRow.alias, initialRow.code);
        const sent = await runner(
          ["send-message", "--title", "Shrooms keeper verification", initialRow.conversation_id, text],
          { timeoutMs: AGENTAPI_TIMEOUT_MS }
        );
        if (sent.ok) {
          return { ok: true, instance_id: instanceId, outcome: "queued" };
        }
        const mapped = mapAgentApiError(sent, "antigravity_challenge_send_failed");
        return { ok: false, instance_id: instanceId, ...mapped };
      } finally {
        if (!dispatched) reservedChallenges.delete(challengeId);
      }
    }

    if (req.type === "notify") {
      const alias = typeof req.alias === "string" ? req.alias.trim().toLowerCase() : "";
      const inboxId = typeof req.inbox_id === "string" ? req.inbox_id.trim() : "";
      if (!alias || !inboxId) {
        return { ok: false, instance_id: instanceId, outcome: "failed", error: "invalid_request" };
      }
      let inbox: { alias: string; harness_session_id: string; address: string } | undefined;
      const db = openSqlite(dbPath, { readonly: true, timeout: 1_000 });
      try {
        inbox = db
          .prepare<[string, string, string], { alias: string; harness_session_id: string; address: string }>(
            `SELECT alias, harness_session_id, address FROM keeper_inboxes
             WHERE inbox_id = ? AND alias = ? AND host_id = ? AND transport = 'antigravity_app'`
          )
          .get(inboxId, alias, hostId);
      } finally {
        db.close();
      }
      if (!inbox) {
        return { ok: false, instance_id: instanceId, outcome: "failed", error: "keeper_not_found" };
      }
      const prefix = "harness:";
      if (!inbox.harness_session_id.startsWith(prefix)) {
        return { ok: false, instance_id: instanceId, outcome: "failed", error: "invalid_keeper_session" };
      }
      const conversationId = inbox.harness_session_id.slice(prefix.length).trim();
      if (!conversationId || inbox.address !== conversationId) {
        return { ok: false, instance_id: instanceId, outcome: "failed", error: "keeper_address_mismatch" };
      }
      // Sidecar constructs the fixed, content-free hint itself and uses normal
      // agentapi send-message (never --as-user).
      const hint = formatAntigravityKeeperHint(inbox.alias);
      const sent = await runner(
        ["send-message", "--title", "Shrooms keeper", conversationId, hint],
        { timeoutMs: AGENTAPI_TIMEOUT_MS }
      );
      if (sent.ok) {
        return { ok: true, instance_id: instanceId, outcome: "queued" };
      }
      const mapped = mapAgentApiError(sent, "antigravity_send_unconfirmed");
      return { ok: false, instance_id: instanceId, ...mapped };
    }

    return { ok: false, instance_id: instanceId, outcome: "failed", error: "unsupported_request" };
  };

  const server = net.createServer((socket) => {
    let buffer = "";
    let handled = false;
    socket.setEncoding("utf8");
    socket.setTimeout(SIDECAR_CLIENT_TIMEOUT_MS, () => socket.destroy());

    const respond = (payload: SidecarResponse) => {
      if (socket.destroyed) return;
      socket.end(JSON.stringify(payload) + "\n");
    };

    socket.on("data", (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) {
        handled = true;
        respond({ ok: false, instance_id: instanceId, outcome: "failed", error: "request_too_large" });
        return;
      }
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      handled = true;
      const line = buffer.slice(0, nl).trim();
      let parsed: SidecarRequest;
      try {
        parsed = JSON.parse(line) as SidecarRequest;
      } catch {
        respond({ ok: false, instance_id: instanceId, outcome: "failed", error: "invalid_json" });
        return;
      }
      void handleRequest(parsed)
        .then(respond)
        .catch(() => respond({ ok: false, instance_id: instanceId, outcome: "ambiguous", error: "sidecar_internal_error" }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        /* best effort */
      }
      resolve();
    });
  });

  const descriptor: AntigravitySidecarDescriptor = {
    version: 1,
    instance_id: instanceId,
    pid: process.pid,
    process_started_at: processStartedAt,
    socket_path: socketPath,
    data_dir: dataDir,
    started_at: now().toISOString()
  };
  writeFileAtomic(descriptorPath, JSON.stringify(descriptor, null, 2) + "\n", 0o600);

  if (options.onReady) {
    void Promise.resolve(options.onReady()).catch(() => { /* startup flush is best-effort */ });
  }

  let closed = false;
  return {
    instanceId,
    socketPath,
    descriptorPath,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const current = readAntigravitySidecarDescriptor(dataDir, env);
      if (current?.instance_id === instanceId) {
        try { fs.unlinkSync(descriptorPath); } catch { /* already gone */ }
        try { fs.unlinkSync(socketPath); } catch { /* already gone */ }
      }
    }
  };
}

function sendSidecarRequest(
  dataDir: string,
  payload: SidecarRequest,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; canSend?: () => boolean } = {}
): Promise<SidecarResponse | null> {
  const env = options.env ?? process.env;
  const descriptor = readAntigravitySidecarDescriptor(dataDir, env);
  if (!descriptor) {
    return Promise.resolve({ ok: false, outcome: "failed", error: "antigravity_sidecar_unavailable", detail: "descriptor:missing" });
  }
  return new Promise((resolve) => {
    let settled = false;
    let written = false;
    let buffer = "";
    const finish = (response: SidecarResponse | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(response);
    };
    const socket = net.createConnection(descriptor.socket_path);
    socket.setEncoding("utf8");
    socket.setTimeout(options.timeoutMs ?? SIDECAR_CLIENT_TIMEOUT_MS, () => {
      finish(
        written
          ? { ok: false, outcome: "ambiguous", error: "antigravity_sidecar_timeout", detail: "write:timeout" }
          : { ok: false, outcome: "failed", error: "antigravity_sidecar_unavailable", detail: "connect:timeout" }
      );
    });
    socket.on("connect", () => {
      if (options.canSend && !options.canSend()) {
        finish({ ok: false, outcome: "failed", error: "native_wake_unavailable" });
        return;
      }
      written = true;
      const wirePayload =
        payload.type === "ping"
          ? payload
          : { ...payload, expected_instance_id: descriptor.instance_id };
      socket.write(JSON.stringify(wirePayload) + "\n");
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      try {
        const parsed = JSON.parse(buffer.slice(0, nl)) as SidecarResponse;
        if (parsed.instance_id && parsed.instance_id !== descriptor.instance_id) {
          if (!parsed.ok && parsed.outcome === "failed" && parsed.error === "antigravity_sidecar_restarted") {
            finish(parsed);
          } else {
            finish({ ok: false, outcome: "ambiguous", error: "antigravity_sidecar_restarted" });
          }
          return;
        }
        finish(parsed);
      } catch {
        finish({ ok: false, outcome: "ambiguous", error: "antigravity_sidecar_invalid_response" });
      }
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? "error";
      finish(
        written
          ? { ok: false, outcome: "ambiguous", error: "antigravity_sidecar_write_failed", detail: `write:${code}` }
          : { ok: false, outcome: "failed", error: "antigravity_sidecar_unavailable", detail: `connect:${code}` }
      );
    });
    socket.on("close", () => {
      if (!settled) {
        finish(
          written
            ? { ok: false, outcome: "ambiguous", error: "antigravity_sidecar_closed", detail: "write:closed" }
            : { ok: false, outcome: "failed", error: "antigravity_sidecar_unavailable", detail: "connect:closed" }
        );
      }
    });
  });
}

export async function pingAntigravitySidecar(
  dataDir: string,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<{ live: true; instanceId: string; pid: number; processStartedAt: string } | { live: false; error: string; detail?: string }> {
  const res = await sendSidecarRequest(dataDir, { type: "ping" }, {
    env: options.env,
    timeoutMs: options.timeoutMs ?? SIDECAR_PING_TIMEOUT_MS
  });
  if (res && res.ok && res.instance_id && typeof res.pid === "number" && typeof res.process_started_at === "string") {
    return { live: true, instanceId: res.instance_id, pid: res.pid, processStartedAt: res.process_started_at };
  }
  return {
    live: false,
    error: res && !res.ok ? res.error : "antigravity_sidecar_unavailable",
    ...(res && !res.ok && res.detail ? { detail: res.detail } : {})
  };
}

export async function sendAntigravityRegistrationChallenge(
  dataDir: string,
  input: { challenge_id: string; conversation_id: string },
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<NativeWakeResult> {
  const res = await sendSidecarRequest(
    dataDir,
    { type: "challenge", challenge_id: input.challenge_id, conversation_id: input.conversation_id },
    options
  );
  if (!res) return { outcome: "failed", error: "antigravity_sidecar_unavailable", local: true };
  if (res.ok) return { outcome: "queued" };
  return {
    outcome: res.outcome,
    error: res.error,
    ...(res.detail ? { detail: res.detail } : {}),
    ...(res.outcome === "failed" && res.error === "antigravity_sidecar_unavailable" ? { local: true } : {})
  };
}

export async function deliverAntigravityApp(
  dataDir: string,
  input: { alias: string; inbox_id: string },
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; canSend?: () => boolean } = {}
): Promise<NativeWakeResult> {
  const res = await sendSidecarRequest(
    dataDir,
    { type: "notify", alias: input.alias, inbox_id: input.inbox_id },
    options
  );
  if (!res) return { outcome: "failed", error: "antigravity_sidecar_unavailable", local: true };
  if (res.ok) return { outcome: "queued" };
  return {
    outcome: res.outcome,
    error: res.error,
    ...(res.detail ? { detail: res.detail } : {}),
    ...(res.outcome === "failed" && res.error === "antigravity_sidecar_unavailable" ? { local: true } : {})
  };
}

export type AntigravitySetupStatus =
  | "manifest_missing"
  | "manifest_stale"
  | "off"
  | "starting"
  | "unreachable"
  | "live"
  | "sandbox_blocked"
  | "unknown";

export type AntigravityChatStatus =
  | "not_desktop"
  | "not_registered"
  | "registered_here"
  | "reattach_needed"
  | "sandbox_blocked";

export type AntigravitySetupNextStep =
  | "open_desktop_chat"
  | "approve_outside_sandbox"
  | "inspect_config"
  | "run_setup_antigravity"
  | "enable_in_automations"
  | "wait_and_recheck"
  | "check_automations_up"
  | "register"
  | "reattach"
  | "check_inbox";

export interface AntigravitySetupCheckResult {
  setup: AntigravitySetupStatus;
  chat: AntigravityChatStatus;
  next: AntigravitySetupNextStep;
  surface: AntigravitySurfaceKind;
  exact_conversation_id: boolean;
  manifest_installed: boolean;
  enabled_in_config: boolean;
  sidecar_live: boolean;
  registration:
    | { status: "registered_here"; alias: string; rooms: number; sets: number }
    | { status: "reattach_needed"; alias: string }
    | { status: "not_registered" }
    | { status: "not_desktop" };
  reason?: string;
}

export interface InspectAntigravitySetupOptions {
  dataDir: string;
  identity: Pick<DerivedIdentity, "agent_id" | "process_metadata">;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  hostId?: string;
  parentPid?: number;
  inspector?: ProcessInspector;
  pingSidecar?: typeof pingAntigravitySidecar;
  /** Optional read-only opener override for tests (e.g. simulating sandbox EACCES/SQLITE_CANTOPEN). */
  openReadonlyDb?: (dbPath: string) => ReturnType<typeof openSqlite>;
  /** Optional stat override for tests (e.g. simulating EACCES on store lookup). */
  statPath?: (targetPath: string) => fs.Stats;
}

function statPathChecked(
  targetPath: string,
  statFn: (p: string) => fs.Stats = fs.statSync
): { kind: "exists"; stats: fs.Stats } | { kind: "missing" } | { kind: "blocked" } {
  try {
    return { kind: "exists", stats: statFn(targetPath) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "EACCES" || code === "EPERM" || isAntigravitySandboxError(error)) return { kind: "blocked" };
    return { kind: "missing" };
  }
}

function readJsonFileChecked(filePath: string): { kind: "ok"; data: unknown } | { kind: "missing" } | { kind: "blocked" } | { kind: "malformed" } {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    try {
      return { kind: "ok", data: JSON.parse(raw) };
    } catch {
      return { kind: "malformed" };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "EACCES" || code === "EPERM" || isAntigravitySandboxError(error)) return { kind: "blocked" };
    return { kind: "malformed" };
  }
}

function validateSidecarManifest(
  data: unknown,
  expectedDataDir: string
): { kind: "valid" } | { kind: "stale"; reason: string } | { kind: "blocked"; reason: string } {
  if (!data || typeof data !== "object") return { kind: "stale", reason: "Shrooms Keeper sidecar manifest is malformed." };
  const obj = data as { command?: unknown; args?: unknown; env?: Record<string, unknown> };
  if (typeof obj.command !== "string" || !obj.command.trim() || !Array.isArray(obj.args)) {
    return { kind: "stale", reason: "Shrooms Keeper sidecar manifest is missing command or args." };
  }
  const command = obj.command.trim();
  const cmdStat = statPathChecked(command);
  if (cmdStat.kind === "blocked") {
    return { kind: "blocked", reason: "Antigravity's sandbox blocked inspecting the sidecar command path. Approve running this same command outside the sandbox." };
  }
  if (cmdStat.kind === "missing" || !cmdStat.stats.isFile()) {
    return { kind: "stale", reason: "Shrooms Keeper sidecar manifest points to a missing or non-file command. Re-run `rooms keeper setup-antigravity`." };
  }
  if (process.platform !== "win32") {
    try {
      fs.accessSync(command, fs.constants.X_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EPERM") {
        return { kind: "blocked", reason: "Antigravity's sandbox blocked checking the sidecar command. Approve running this same command outside the sandbox." };
      }
      return { kind: "stale", reason: "Shrooms Keeper sidecar manifest command is not executable. Re-run `rooms keeper setup-antigravity`." };
    }
  }
  const args = obj.args.filter((entry): entry is string => typeof entry === "string");
  if (args.length !== obj.args.length) {
    return { kind: "stale", reason: "Shrooms Keeper sidecar manifest args must be strings. Re-run `rooms keeper setup-antigravity`." };
  }
  const validStandalone = args.length === 1 && args[0] === "antigravity-sidecar";
  const validNodeScript = args.length === 2 && path.isAbsolute(args[0]!) && args[1] === "antigravity-sidecar";
  if (!validStandalone && !validNodeScript) {
    return { kind: "stale", reason: "Shrooms Keeper sidecar manifest does not invoke `antigravity-sidecar`. Re-run `rooms keeper setup-antigravity`." };
  }
  if (validNodeScript) {
    const scriptStat = statPathChecked(args[0]!);
    if (scriptStat.kind === "blocked") {
      return { kind: "blocked", reason: "Antigravity's sandbox blocked inspecting the sidecar CLI script. Approve running this same command outside the sandbox." };
    }
    if (scriptStat.kind === "missing" || !scriptStat.stats.isFile()) {
      return { kind: "stale", reason: "Shrooms Keeper sidecar manifest points to a missing or non-file CLI script. Re-run `rooms keeper setup-antigravity`." };
    }
    try {
      fs.accessSync(args[0]!, fs.constants.R_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EACCES" || code === "EPERM") {
        return { kind: "blocked", reason: "Antigravity's sandbox blocked reading the sidecar CLI script. Approve running this same command outside the sandbox." };
      }
      return { kind: "stale", reason: "Shrooms Keeper sidecar manifest CLI script is unreadable. Re-run `rooms keeper setup-antigravity`." };
    }
  }
  const manifestDataDir = typeof obj.env?.TALKING_STICK_DATA_DIR === "string" ? obj.env.TALKING_STICK_DATA_DIR.trim() : "";
  if (manifestDataDir && path.resolve(manifestDataDir) !== path.resolve(expectedDataDir)) {
    return { kind: "stale", reason: "Shrooms Keeper sidecar manifest points to a different room store. Re-run `rooms keeper setup-antigravity`." };
  }
  return { kind: "valid" };
}

/**
 * Pure read-only check for skill-driven Antigravity Desktop keeper setup.
 * Never writes sidecar.json, never writes config.json, never creates a new store,
 * and never exposes conversation IDs, codes, socket paths, or sibling names.
 */
export async function inspectAntigravityKeeperSetup(
  options: InspectAntigravitySetupOptions
): Promise<AntigravitySetupCheckResult> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const hostId =
    options.hostId ??
    options.identity.process_metadata.harness_host_id ??
    options.identity.process_metadata.host_id ??
    os.hostname();
  const dataDir = path.resolve(options.dataDir);
  const storePath = resolveDatabasePath({ dataDir });
  const geminiConfigDir = path.join(homeDir, ".gemini", "config");
  const manifestPath = antigravitySidecarManifestPath(homeDir);
  const configPath = path.join(geminiConfigDir, "config.json");

  const inspector = options.inspector ?? createSystemProcessInspector();
  const parentPid = options.parentPid ?? process.ppid;
  const surface: AntigravitySurfaceKind =
    (options.identity.process_metadata.harness_surface as AntigravitySurfaceKind | undefined) ??
    classifyAntigravitySurface(env, parentPid, inspector);
  const conversationId = env.ANTIGRAVITY_CONVERSATION_ID?.trim() || null;
  const exactConversationId =
    Boolean(conversationId) && options.identity.process_metadata.exact_conversation_id !== false;
  // Inside macOS sandbox-exec, setuid `ps` fails completely so parent inspection returns null.
  // Distinguish failed process inspection (sandbox_blocked) from a proven non-Desktop parent (not_desktop).
  const processInspectionBlocked =
    surface === "unknown" &&
    exactConversationId &&
    !options.identity.process_metadata.process_started_at &&
    !inspector.inspect(parentPid);

  // 1. Inspect chat identity & exact registration (read-only, never creates a store).
  let chat: AntigravityChatStatus;
  let registration: AntigravitySetupCheckResult["registration"];
  let chatReason: string | undefined;
  let storeExists = false;

  if (processInspectionBlocked) {
    chat = "sandbox_blocked";
    registration = { status: "not_registered" };
    chatReason = "Antigravity's sandbox blocked process inspection (`ps`). Approve running this same command outside the sandbox.";
  } else if (surface !== "desktop" || !exactConversationId) {
    chat = "not_desktop";
    registration = { status: "not_desktop" };
    chatReason =
      surface === "managed"
        ? "Server-managed Antigravity workers cannot register as an Antigravity Desktop keeper."
        : surface === "ide"
          ? "This session is running in Antigravity IDE, not Antigravity Desktop."
          : surface === "cli"
            ? "This session is running in Antigravity CLI (agy), not Antigravity Desktop."
            : !exactConversationId
              ? "ANTIGRAVITY_CONVERSATION_ID is missing. Open a dedicated Antigravity Desktop chat outside any room."
              : "Could not verify Antigravity Desktop process ancestry for this session.";
  } else {
    chat = "not_registered";
    registration = { status: "not_registered" };
    const storeStat = statPathChecked(storePath, options.statPath);
    if (storeStat.kind === "blocked") {
      chat = "sandbox_blocked";
      chatReason = `Antigravity's sandbox blocked access to the rooms store (${storePath}). Approve running this command outside the sandbox.`;
    } else if (storeStat.kind === "exists") {
      storeExists = true;
      try {
        const db = (
          options.openReadonlyDb ??
          ((p: string) => openSqlite(p, { readonly: true, fileMustExist: true, timeout: 1_000 }))
        )(storePath);
        try {
          const hasTable = db
            .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'keeper_inboxes'")
            .get();
          if (hasTable) {
            const harnessSessionId = `harness:${conversationId}`;
            const row = db
              .prepare<
                [string, string, string],
                { inbox_id: string; alias: string; agent_id: string; pid: number; process_started_at: string }
              >(
                `SELECT inbox_id, alias, agent_id, pid, process_started_at
                 FROM keeper_inboxes
                 WHERE host_id = ? AND transport = 'antigravity_app' AND harness_session_id = ? AND address = ?`
              )
              .get(hostId, harnessSessionId, conversationId!);
            if (row && row.agent_id === options.identity.agent_id) {
              const callerPid = options.identity.process_metadata.harness_pid ?? options.identity.process_metadata.pid;
              const callerStarted = (
                options.identity.process_metadata.harness_process_started_at ??
                options.identity.process_metadata.process_started_at ??
                ""
              ).trim();
              if (callerPid && row.pid === callerPid && callerStarted && row.process_started_at.trim() === callerStarted) {
                const roomsCount =
                  db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM room_keepers WHERE inbox_id = ?").get(row.inbox_id)?.n ?? 0;
                const setsCount =
                  db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM set_keepers WHERE inbox_id = ?").get(row.inbox_id)?.n ?? 0;
                chat = "registered_here";
                registration = { status: "registered_here", alias: row.alias, rooms: roomsCount, sets: setsCount };
              } else {
                chat = "reattach_needed";
                registration = { status: "reattach_needed", alias: row.alias };
              }
            }
          }
        } finally {
          db.close();
        }
      } catch (error) {
        if (isAntigravitySandboxError(error)) {
          chat = "sandbox_blocked";
          chatReason = `Antigravity's sandbox blocked access to the rooms store (${storePath}). Approve running this command outside the sandbox.`;
        } else {
          throw error;
        }
      }
    }
  }

  // 2. Inspect sidecar manifest, config.json (read-only), descriptor, and live socket ping.
  const manifestRead = readJsonFileChecked(manifestPath);
  const configRead = readJsonFileChecked(configPath);
  const configDirStat = statPathChecked(geminiConfigDir);
  const configDirExists = configDirStat.kind === "exists";
  const descriptorDirStat = statPathChecked(antigravitySidecarDir(dataDir, env));
  const descriptorRead = readJsonFileChecked(antigravitySidecarDescriptorPath(dataDir, env));
  const enabledInConfig =
    configRead.kind === "ok" &&
    Boolean((configRead.data as { sidecars?: Record<string, { enabled?: unknown }> })?.sidecars?.[ANTIGRAVITY_SIDECAR_ID]?.enabled === true);
  const manifestInstalled = manifestRead.kind === "ok" || manifestRead.kind === "malformed";

  const descriptor = readAntigravitySidecarDescriptor(dataDir, env);
  const ping = await (options.pingSidecar ?? pingAntigravitySidecar)(dataDir, { env });
  const sidecarLive = ping.live;
  const pingBlocked =
    !ping.live &&
    Boolean(
      ping.error?.includes("EACCES") ||
        ping.error?.includes("EPERM") ||
        ping.detail?.includes("EACCES") ||
        ping.detail?.includes("EPERM")
    );

  let setup: AntigravitySetupStatus;
  let setupReason: string | undefined;

  if (
    manifestRead.kind === "blocked" ||
    configRead.kind === "blocked" ||
    configDirStat.kind === "blocked" ||
    descriptorDirStat.kind === "blocked" ||
    descriptorRead.kind === "blocked" ||
    pingBlocked
  ) {
    setup = "sandbox_blocked";
    setupReason = "Antigravity's sandbox blocked reading Antigravity configuration or the sidecar socket. Approve running this same command outside the sandbox.";
  } else if (manifestRead.kind === "missing" && !configDirExists && !storeExists && chat !== "sandbox_blocked") {
    setup = "unknown";
    setupReason = "Neither the Antigravity config folder nor the rooms store is visible from this shell (possibly sandboxed). Approve running this same command outside the sandbox and re-check.";
  } else if (manifestRead.kind === "missing") {
    setup = "manifest_missing";
    setupReason = "Shrooms Keeper sidecar manifest is not installed yet. Run `rooms keeper setup-antigravity`.";
  } else if (manifestRead.kind === "malformed") {
    setup = "manifest_stale";
    setupReason = "Shrooms Keeper sidecar manifest is malformed. Re-run `rooms keeper setup-antigravity`.";
  } else {
    const manifestCheck = validateSidecarManifest(manifestRead.data, dataDir);
    if (manifestCheck.kind === "blocked") {
      setup = "sandbox_blocked";
      setupReason = manifestCheck.reason;
    } else if (manifestCheck.kind === "stale") {
      setup = "manifest_stale";
      setupReason = manifestCheck.reason;
    } else if (sidecarLive) {
      setup = "live";
    } else if (configRead.kind === "malformed") {
      setup = "unknown";
      setupReason = "Antigravity config.json is malformed; inspect it before enabling Shrooms Keeper.";
    } else if (!enabledInConfig) {
      setup = "off";
      setupReason = "Shrooms Keeper is installed but not enabled. Switch it on in Antigravity Desktop > Automations (under Paused) and confirm it shows Up.";
    } else if (!descriptor) {
      setup = "starting";
      setupReason = "Shrooms Keeper is enabled in config.json but has not finished starting yet. Wait briefly and re-check.";
    } else {
      setup = "unreachable";
      setupReason = "Shrooms Keeper is enabled in config.json, but its sidecar socket did not respond. Verify it shows Up in Antigravity Desktop > Automations.";
    }
  }

  // 3. Determine single unambiguous next step.
  let next: AntigravitySetupNextStep;
  if (chat === "not_desktop") {
    next = "open_desktop_chat";
  } else if (chat === "sandbox_blocked" || setup === "sandbox_blocked") {
    next = "approve_outside_sandbox";
  } else if (setup === "unknown") {
    next = configRead.kind === "malformed" ? "inspect_config" : "approve_outside_sandbox";
  } else if (setup === "manifest_missing" || setup === "manifest_stale") {
    next = "run_setup_antigravity";
  } else if (setup === "off") {
    next = "enable_in_automations";
  } else if (setup === "starting") {
    next = "wait_and_recheck";
  } else if (setup === "unreachable") {
    next = "check_automations_up";
  } else if (chat === "registered_here") {
    next = "check_inbox";
  } else if (chat === "reattach_needed") {
    next = "reattach";
  } else {
    next = "register";
  }

  const reason = chatReason ?? setupReason;
  return {
    setup,
    chat,
    next,
    surface,
    exact_conversation_id: exactConversationId,
    manifest_installed: manifestInstalled,
    enabled_in_config: enabledInConfig,
    sidecar_live: sidecarLive,
    registration,
    ...(reason ? { reason } : {})
  };
}
