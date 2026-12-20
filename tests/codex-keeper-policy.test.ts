import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerSpec } from "../src/server/adapter.js";
import { CodexKeeperSession } from "../src/server/adapters/codex-keeper-session.js";
import { createKeeperProfile, inspectKeeperProfile } from "../src/server/adapters/codex-keeper-profile.js";
import { describe, expect, it } from "vitest";
import { checkKeeperDiscovery, keeperCodexFlags, verifyKeeperOpen } from "../src/server/adapters/codex-keeper-policy.js";

const cwd = "/scratch/empty";
const home = "/scratch/profile";
const thread = { id: "owned", cwd, status: { type: "idle" }, environments: [] };
const local = { environmentId: "local", cwd, runtimeWorkspaceRoots: [cwd] };
const open = { thread, cwd, approvalPolicy: "on-request", approvalsReviewer: "user", instructionSources: [],
  runtimeWorkspaceRoots: [], sandbox: { type: "readOnly", networkAccess: false } };
const resumed = { ...open, thread: { ...thread, environments: [local] }, runtimeWorkspaceRoots: [cwd] };
const layers = [{ name: { type: "sessionFlags" }, config: {} },
  { name: { type: "user", file: home + "/config.toml", profile: null }, config: {} }];
const config = { web_search: "disabled", cli_auth_credentials_store: "file" };
const flags = keeperCodexFlags();
const data = flags.flatMap((name, i) => flags[i - 1] === "--disable" || flags[i - 1] === "--enable"
  ? [{ name, enabled: flags[i - 1] === "--enable" || name === "unified_exec" }] : []);

function fixture(overrides: Record<string, object | undefined> = {}) {
  const calls: [string, object][] = [];
  const pages: Record<string, object | undefined> = {
    "config/read": { config, layers }, "app/list": { data: [], nextCursor: null },
    "mcpServerStatus/list": { data: [], nextCursor: null },
    "plugin/list": { marketplaces: [], marketplaceLoadErrors: [], featuredPluginIds: [] },
    "thread/settings/update": {}, "experimentalFeature/list": { data, nextCursor: null },
    "thread/read": { thread }, ...overrides
  };
  return { calls, request: async (method: string, params: object) => {
    calls.push([method, params]);
    if (!(method in pages)) throw new Error("Unexpected method");
    return { ...pages[method] };
  } };
}

describe("private Codex keeper protocol evidence", () => {
  it("accepts an empty new thread without updating its settings", async () => {
    const { request, calls } = fixture();
    await checkKeeperDiscovery(request, cwd, home);
    expect(await verifyKeeperOpen(request, open, cwd)).toBe("owned");
    expect(calls.map(([name]) => name)).toEqual(["config/read", "mcpServerStatus/list", "app/list",
      "plugin/list", "experimentalFeature/list", "thread/read"]);
  });
  it("clears only environments on resume and verifies the owned thread afterwards", async () => {
    const { request, calls } = fixture();
    expect(await verifyKeeperOpen(request, resumed, cwd, "owned")).toBe("owned");
    expect(calls).toEqual([["thread/settings/update", { threadId: "owned", environments: [] }],
      ["experimentalFeature/list", { threadId: "owned", limit: 512 }], ["thread/read", { threadId: "owned" }]]);
  });
  it.each([
    { "config/read": { layers, config: { ...config, cli_auth_credentials_store: "keyring" } } },
    { "config/read": { config, layers: [...layers, { name: { type: "project" } }] } },
    { "config/read": { config, layers: [...layers, { name: { type: "system" }, config: { hooks: {} } }] } },
    { "app/list": { data: [], nextCursor: "more" } },
    { "mcpServerStatus/list": { data: [{}], nextCursor: null } },
    { "plugin/list": { marketplaces: [], marketplaceLoadErrors: [{}], featuredPluginIds: [] } }
  ])("rejects inherited or incomplete discovery proof %#", async bad => {
    await expect(checkKeeperDiscovery(fixture(bad).request, cwd, home)).rejects.toThrow(/isolation/);
  });
  it.each([
    { thread: { ...thread, id: "other" } }, { thread: { ...thread, status: { type: "active" } } },
    { thread: { ...thread, environments: [{ ...local, cwd: "/other" }] } },
    { sandbox: { type: "readOnly" } }, { sandbox: { type: "readOnly", networkAccess: true } },
    { sandbox: { type: "workspaceWrite", networkAccess: false } },
    { instructionSources: ["AGENTS.md"] }, { runtimeWorkspaceRoots: ["/other"] },
    { approvalsReviewer: "guardian_subagent" }, { approvalPolicy: "never" }
  ])("rejects unsafe or crossed resume before updating anything %#", async bad => {
    const { request, calls } = fixture();
    await expect(verifyKeeperOpen(request, { ...resumed, ...bad }, cwd, "owned")).rejects.toThrow(/isolation/);
    expect(calls).toEqual([]);
  });
  it.each([
    { "thread/read": { thread: resumed.thread } },
    { "thread/read": { thread: { ...thread, id: "other" } } },
    { "experimentalFeature/list": { data, nextCursor: "more" } },
    ...["shell_tool", "goals", "plugins", "hooks", "multi_agent", "code_mode", "skip_host_skill_discovery"].map(name => ({
      "experimentalFeature/list": { data: data.filter(f => f.name !== name), nextCursor: null }
    }))
  ])("requires complete post-resume evidence %#", async bad => {
    await expect(verifyKeeperOpen(fixture(bad).request, resumed, cwd, "owned")).rejects.toThrow(/isolation/);
  });
});

it.skipIf(process.platform !== "darwin")("names only the initial private thread and refuses replacement or inherited tools on resume", async () => {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keeper-session-")));
  try {
    const profile = "a".repeat(32);
    const cwd = createKeeperProfile(state, profile);
    const dirs = inspectKeeperProfile(state, profile);
    // Presence marker only. No provider or auth client runs.
    fs.writeFileSync(path.join(dirs.profile, "auth.json"), "{}", { mode: 0o600 });
    const spec: WorkerSpec = { harness: "codex", worker_id: "keeper-atlas", state_dir: state, cwd, env: [],
      permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" },
      keeper: { alias: "atlas", profile_id: profile, remote_control: false } };
    const opened = { ...open, cwd, thread: { ...thread, cwd } };
    const f = fixture({
      "config/read": { config, layers: [layers[0], { name: { type: "user", file: dirs.profile + "/config.toml", profile: null }, config: {} }] },
      "account/read": { account: { type: "chatgpt" } }, "thread/start": opened, "thread/resume": opened,
      "thread/read": { thread: opened.thread }, "thread/name/set": {}
    });
    const first = new CodexKeeperSession(spec, f.request);
    expect(await first.open()).toBe("owned");
    first.close();
    const resumed = new CodexKeeperSession({ ...spec, resume_session_id: "owned" }, f.request);
    expect(await resumed.open()).toBe("owned");
    expect(f.calls.filter(([method]) => method === "thread/name/set")).toEqual([
      ["thread/name/set", { threadId: "owned", name: "atlas" }]]);
    await expect(new CodexKeeperSession(spec, f.request).open()).rejects.toThrow();
    await expect(new CodexKeeperSession({ ...spec, resume_session_id: "wrong" }, f.request).open()).rejects.toThrow();
    fs.writeFileSync(path.join(dirs.profile, "hooks.json"), "{}");
    expect(await resumed.ask({ requestId: "one", threadId: "owned", text: "question",
      current: () => true, bind: () => true })).toBeNull();
    expect(f.calls.map(([method]) => method).filter(m => ["thread/start", "thread/resume", "turn/start"].includes(m)))
      .toEqual(["thread/start", "thread/resume"]);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});
