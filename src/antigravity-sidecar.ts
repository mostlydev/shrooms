import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { resolveDatabasePath } from "./db.js";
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
): Promise<{ live: true; instanceId: string; pid: number; processStartedAt: string } | { live: false; error: string }> {
  const res = await sendSidecarRequest(dataDir, { type: "ping" }, {
    env: options.env,
    timeoutMs: options.timeoutMs ?? SIDECAR_PING_TIMEOUT_MS
  });
  if (res && res.ok && res.instance_id && typeof res.pid === "number" && typeof res.process_started_at === "string") {
    return { live: true, instanceId: res.instance_id, pid: res.pid, processStartedAt: res.process_started_at };
  }
  return { live: false, error: res && !res.ok ? res.error : "antigravity_sidecar_unavailable" };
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
