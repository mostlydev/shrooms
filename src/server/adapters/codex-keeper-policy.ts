import { StartProtocolError } from "../adapter.js";

type Json = Record<string, unknown>;
type Request = (method: string, params: Json) => Promise<Json>;

function unsupported(): never {
  throw new StartProtocolError("Cannot verify Codex keeper isolation. No keeper input was sent.", {});
}

function record(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) unsupported();
  return value as Json;
}

function empty(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

// This is the inner protocol check. It cannot replace process confinement:
// unified_exec can report enabled even when explicitly disabled. The native
// child must be unable to fork or execute another program before initialize.
const off = [
  "daemon_auto_start", "shell_tool", "goals", "sleep_tool", "tool_suggest", "shell_snapshot", "js_repl", "code_mode", "code_mode_host",
  "view_image", "image_generation", "hooks", "plugin_hooks", "plugins", "remote_plugin",
  "apps", "enable_mcp_apps", "browser_use", "browser_use_external", "in_app_browser",
  "in_app_local_automation", "computer_use", "mcp_connection_sharing", "skill_mcp_dependency_install",
  "multi_agent", "multi_agent_v2", "memories", "external_agent_memory_import", "system_proxy_fallback",
  "web_search_request", "web_search_cached", "standalone_web_search", "request_permissions_tool",
  "apply_patch_freeform", "config_tools"
];

export function keeperCodexFlags(): string[] {
  return [
    "--enable", "skip_host_skill_discovery", "--disable", "unified_exec",
    ...off.flatMap(name => ["--disable", name]),
    "-c", 'web_search="disabled"', "-c", 'cli_auth_credentials_store="file"',
    "-c", "apps._default.enabled=false", "-c", "analytics.enabled=false",
    "-c", "check_for_update_on_startup=false"
  ];
}

export async function checkKeeperDiscovery(request: Request, cwd: string, home: string): Promise<void> {
  const { config, layers } = await request("config/read", { cwd, includeLayers: true });
  if (record(config).web_search !== "disabled" || record(config).cli_auth_credentials_store !== "file" ||
      !Array.isArray(layers)) unsupported();
  const seen = new Set<string>();
  for (const layer of layers) {
    const name = record(record(layer).name);
    const type = name.type;
    if (typeof type !== "string" || seen.has(type)) unsupported();
    seen.add(type);
    if (type === "sessionFlags") continue;
    if (type !== "system" && type !== "user") unsupported();
    if (Object.keys(record(layer.config)).length || (type === "user" &&
        (name.file !== home + "/config.toml" || name.profile !== null))) unsupported();
  }
  if (!seen.has("user") || !seen.has("sessionFlags")) unsupported();
  for (const method of ["mcpServerStatus/list", "app/list"]) {
    const page = await request(method, {});
    if (!empty(page.data) || page.nextCursor !== null) unsupported();
  }
  const plugins = await request("plugin/list", {});
  if (!empty(plugins.marketplaces) || !empty(plugins.marketplaceLoadErrors) || !empty(plugins.featuredPluginIds)) unsupported();
}

function checkIdentity(thread: Json, cwd: string, expected?: string): string {
  if (typeof thread.id !== "string" || !thread.id.trim() || (expected !== undefined && thread.id !== expected) ||
      thread.cwd !== cwd || record(thread.status).type !== "idle") unsupported();
  return thread.id;
}

export async function checkKeeperThread(request: Request, cwd: string, threadId: string): Promise<void> {
  const page = await request("experimentalFeature/list", { threadId, limit: 512 });
  if (!Array.isArray(page.data) || page.nextCursor !== null) unsupported();
  const enabled = new Map<string, boolean>();
  for (const item of page.data) {
    const { name, enabled: on } = record(item);
    if (typeof name !== "string" || typeof on !== "boolean" || enabled.has(name)) unsupported();
    enabled.set(name, on);
  }
  if (!enabled.get("skip_host_skill_discovery") || off.some(name => enabled.get(name) !== false)) unsupported();
  const thread = record((await request("thread/read", { threadId })).thread);
  checkIdentity(thread, cwd, threadId);
  if (!empty(thread.environments)) unsupported();
}

export async function verifyKeeperOpen(request: Request, result: Json, cwd: string, resume?: string): Promise<string> {
  const thread = record(result.thread);
  const id = checkIdentity(thread, cwd, resume);
  const sandbox = record(result.sandbox);
  if (sandbox.type !== "readOnly" || sandbox.networkAccess !== false || result.approvalPolicy !== "on-request" ||
      result.approvalsReviewer !== "user" || result.cwd !== cwd || !empty(result.instructionSources)) unsupported();
  if (resume !== undefined) {
    // Resume has no environments parameter. Only the empty private cwd may
    // appear as its temporary local root. Clear it before accepting any work.
    const roots = result.runtimeWorkspaceRoots;
    if (!empty(roots) && !(Array.isArray(roots) && roots.length === 1 && roots[0] === cwd)) unsupported();
    if (!empty(thread.environments)) {
      if (!Array.isArray(thread.environments) || thread.environments.length !== 1) unsupported();
      const local = record(thread.environments[0]);
      if (local.environmentId !== "local" || local.cwd !== cwd || !Array.isArray(local.runtimeWorkspaceRoots) ||
          local.runtimeWorkspaceRoots.length !== 1 || local.runtimeWorkspaceRoots[0] !== cwd) unsupported();
    }
    await request("thread/settings/update", { threadId: id, environments: [] });
  } else if (!empty(thread.environments) || !empty(result.runtimeWorkspaceRoots)) unsupported();
  await checkKeeperThread(request, cwd, id);
  return id;
}
