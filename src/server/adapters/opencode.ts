import { capabilitiesFor } from "./catalog.js";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createProcessEvidence } from "../../server-process-evidence.js";
import type { ProcessInspector } from "../../process-utils.js";
import { AuthModeError, StartProtocolError, type Capabilities, type HarnessAdapter, type SpawnedProcess, type WorkerHandle, type WorkerModelCatalog, type WorkerModelOption, type WorkerSpec } from "../adapter.js";
import { OPENCODE_STOCK_OAUTH_PROVIDERS, openCodePermissionEnv, parseOpenCodeModelRef,
  readOpenCodeServerGateSurface, resolveOpenCodeV2Executable, verifyOpenCodeSubscriptionRoute,
  type OpenCodeGateSurface, type VerifiedOpenCodeRoute } from "./opencode-gate.js";
import { openCodeRequestGuardActive, renderOpenCodeRequestGuard } from "./opencode-request-guard.js";
import { startOpencodeWorker } from "./opencode-worker.js";
import { workerEnvironment } from "./process.js";

/** Null means the native directory has yet to publish a policy-filtered catalog. */
export function decideOpenCodeRoute(surface: OpenCodeGateSurface, allowedProviders: readonly string[],
  model?: string): VerifiedOpenCodeRoute | null {
  if (surface.allowedPolicyResources.some((resource) => !allowedProviders.includes(resource))) {
    throw new AuthModeError("wrong_auth_mode", "An OpenCode configuration allows another model provider. Use a subscription-only provider policy for this worker.");
  }
  if (!surface.integrations.length || surface.models.some((row) => !allowedProviders.includes(row.providerID))) return null;
  const route = verifyOpenCodeSubscriptionRoute(surface, model);
  for (const row of surface.models) {
    if (row.providerID !== route.providerID || row.id !== route.id) {
      verifyOpenCodeSubscriptionRoute(surface, `${row.providerID}/${row.id}`);
    }
  }
  return route;
}

/**
 * Builds the live model catalog from a surface that has ALREADY passed the whole-surface
 * `decideOpenCodeRoute` check. Never filters an invalid surface to make it pass.
 */
export function buildOpencodeCatalog(
  surface: OpenCodeGateSurface,
  allowedProviders: readonly string[],
  fetchedAt: string
): WorkerModelCatalog {
  let defaultModel: string | null = null;
  if (surface.defaultModel) {
    try {
      const defRoute = decideOpenCodeRoute(surface, allowedProviders, undefined);
      if (defRoute) defaultModel = `${defRoute.providerID}/${defRoute.id}`;
    } catch {
      defaultModel = null;
    }
  }
  const seen = new Set<string>();
  const models: WorkerModelOption[] = [];
  for (const row of surface.models) {
    const id = `${row.providerID}/${row.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: id,
      resolved_model: id,
      variant: "default",
      applies_live: allowedProviders.includes(row.providerID),
      ...(defaultModel === id ? { is_default: true } : {})
    });
  }
  return {
    models,
    default_model: defaultModel, capabilities: capabilitiesFor("opencode"),
    default_variant: defaultModel ? "default" : null,
    allowed_providers: [...allowedProviders].sort(),
    fetched_at: fetchedAt
  };
}

export interface OpencodeAdapterOptions {
  /** Injectable executable and prefix for deterministic protocol fixtures. */
  command?: string;
  argsPrefix?: string[];
  startTimeoutMs?: number;
  requestTimeoutMs?: number;
  ackTimeoutMs?: number;
  processInspector?: ProcessInspector;
}

export class OpencodeAdapter implements HarnessAdapter {
  readonly harness = "opencode" as const;
  constructor(private readonly options: OpencodeAdapterOptions = {}) {}

  capabilities(): Capabilities {
    const supported = process.platform === "darwin" || process.platform === "linux";
    return {
      prompt: supported,
      steer: false,
      resume: supported,
      interrupt: supported,
      approvals: supported,
      ...(supported ? { model_switch: "next_turn" as const } : {})
    };
  }

  async start(spec: WorkerSpec, generation: number, onSpawn: (process: SpawnedProcess) => void, signal?: AbortSignal): Promise<WorkerHandle> {
    if (spec.harness !== "opencode" || spec.permissions.harness !== "opencode") {
      throw new Error("OpenCode needs explicit OpenCode permissions.");
    }
    const startupRequestedModel = spec.model_override_reset
      ? undefined
      : (spec.model_override ?? spec.model);
    const candidateProvider = startupRequestedModel === undefined ? null : parseOpenCodeModelRef(startupRequestedModel).providerID;
    const allowedProviders = Object.keys(OPENCODE_STOCK_OAUTH_PROVIDERS)
      .filter((provider) => candidateProvider === null || candidateProvider === provider);
    if (allowedProviders.length === 0) {
      throw new AuthModeError("wrong_auth_mode", "Use a stock Anthropic or OpenAI OAuth model for this OpenCode worker.");
    }
    signal?.throwIfAborted();
    if (!spec.state_dir) throw new Error("A managed OpenCode worker needs the server's state directory.");
    const env = workerEnvironment(spec);
    const command = this.options.command ?? resolveOpenCodeV2Executable(env);
    const cwd = fs.realpathSync(spec.cwd);
    // The native PTY daemon is scoped by XDG_STATE_HOME. Each worker must
    // own its PTY lifecycle separately from interactive OpenCode and peers.
    const stateHome = path.join(spec.state_dir, "workers", spec.worker_id, "opencode-state");
    fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    env.XDG_STATE_HOME = stateHome;
    // A config file outranks a project provider policy. The env-content
    // overlay is lower priority and is used only for tool permissions.
    const policy = path.join(stateHome, `provider-policy-${generation}.json`);
    const pluginDir = path.join(stateHome, `request-guard-${generation}`);
    const token = spec.server_env?.TT_SERVER_TOKEN;
    const endpoint = spec.server_env?.TT_SERVER_ENDPOINT;
    const evidence = token && endpoint ? createProcessEvidence({
      stateDir: spec.state_dir, workerId: spec.worker_id, generation, harness: this.harness, endpoint, token
    }) : null;
    if (evidence) env.TT_SERVER_PROCESS_FILE = evidence.file;

    const cleanup = () => {
      evidence?.clear();
      try { fs.rmSync(policy, { force: true }); } catch { /* The old generation's file is no longer used. */ }
      try { fs.rmSync(pluginDir, { recursive: true, force: true }); } catch { /* The old generation's plugin is no longer used. */ }
    };
    try {
      fs.mkdirSync(pluginDir, { mode: 0o700 });
      fs.writeFileSync(path.join(pluginDir, "index.js"), renderOpenCodeRequestGuard(allowedProviders), { flag: "wx", mode: 0o600 });
      fs.writeFileSync(policy, JSON.stringify({ policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        ...allowedProviders.map((resource) => ({ action: "provider.use", resource, effect: "allow" })),
        { action: "plugin.use", resource: "*", effect: "deny" },
        { action: "plugin.use", resource: pluginDir, effect: "allow" }
      ], plugins: [pluginDir] }), { flag: "wx", mode: 0o600 });
      env.OPENCODE_CONFIG = policy;
      const hasExplicitStartupChange = Boolean(spec.model_override_reset || spec.model_override !== undefined);
      return await startOpencodeWorker({
        command,
        argsPrefix: this.options.argsPrefix,
        startTimeoutMs: this.options.startTimeoutMs,
        requestTimeoutMs: this.options.requestTimeoutMs,
        ackTimeoutMs: this.options.ackTimeoutMs,
        processInspector: this.options.processInspector,
        cwd, generation, env: { ...env, ...openCodePermissionEnv(spec.permissions) },
        resumeSessionId: spec.resume_session_id, signal,
        onSpawn: (spawned) => {
          evidence?.record(spawned);
          onSpawn(spawned);
        },
        onExit: cleanup,
        beforePrompt: async (server) => {
          if (!await openCodeRequestGuardActive({ ...server, pluginDir })) {
            throw new AuthModeError("wrong_auth_mode", "The OpenCode worker's model request guard is no longer active.");
          }
        },
        verifyModelSwitch: async ({ url, authorization, cwd, signal }, requestedModel) => {
          const surface = await readOpenCodeServerGateSurface({
            baseUrl: url, authHeader: authorization, directory: cwd, signal,
            timeoutMs: this.options.requestTimeoutMs ?? 10_000
          });
          const route = decideOpenCodeRoute(surface, allowedProviders, requestedModel ?? undefined);
          if (!route) {
            throw new AuthModeError("wrong_auth_mode", "OpenCode did not publish a verified subscription model catalog.");
          }
          if (!allowedProviders.includes(route.providerID)) {
            throw new AuthModeError("wrong_auth_mode", `Provider "${route.providerID}" requires a restart under this worker's OAuth policy.`);
          }
          if (!await openCodeRequestGuardActive({ url, authorization, cwd, pluginDir, signal })) {
            throw new AuthModeError("wrong_auth_mode", "The OpenCode worker's model request guard is no longer active.");
          }
          return {
            model: { providerID: route.providerID, id: route.id },
            catalog: buildOpencodeCatalog(surface, allowedProviders, new Date().toISOString())
          };
        },
        beforeSession: async ({ url, authorization, cwd, signal }) => {
          const deadline = Date.now() + 8_000;
          for (;;) {
            const surface = await readOpenCodeServerGateSurface({
              baseUrl: url, authHeader: authorization, directory: cwd, signal,
              timeoutMs: Math.max(1, deadline - Date.now())
            });
            // Native startup serves HTTP before directory integrations and policy are ready.
            const route = decideOpenCodeRoute(surface, allowedProviders, startupRequestedModel);
            if (route && await openCodeRequestGuardActive({
              url, authorization, cwd, pluginDir,
              signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))])
            })) {
              const resolvedKey = `${route.providerID}/${route.id}`;
              if (hasExplicitStartupChange && spec.expected_resolved_model && resolvedKey !== spec.expected_resolved_model) {
                throw new StartProtocolError(
                  `OpenCode model route changed from ${spec.expected_resolved_model} to ${resolvedKey}; retry to confirm.`,
                  { method: "session/model", phase: "rejected" }
                );
              }
              return {
                model: { providerID: route.providerID, id: route.id },
                catalog: buildOpencodeCatalog(surface, allowedProviders, new Date().toISOString()),
                applyModelOnResume: Boolean(spec.resume_session_id && hasExplicitStartupChange)
              };
            }
            if (Date.now() >= deadline) {
              throw new AuthModeError("wrong_auth_mode", "OpenCode did not activate the worker's subscription policy and request guard.");
            }
            await delay(100, undefined, { signal });
          }
        }
      });
    } catch (error) {
      cleanup();
      throw error;
    }
  }
}
