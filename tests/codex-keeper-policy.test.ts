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
    expect(await first.open()).toEqual({ threadId: "owned", threadModel: null, threadModelSource: "unknown", threadEffort: null });
    first.close();
    const resumed = new CodexKeeperSession({ ...spec, resume_session_id: "owned" }, f.request);
    expect(await resumed.open()).toEqual({ threadId: "owned", threadModel: null, threadModelSource: "unknown", threadEffort: null });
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

it.skipIf(process.platform !== "darwin")("passes starting model on fresh Codex keeper start, respects override/reset precedence on resume, reports only validated returned evidence, and fails without fallback on rejection", async () => {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keeper-session-model-")));
  try {
    const mkProfile = (profile: string) => {
      const pCwd = createKeeperProfile(state, profile);
      const dirs = inspectKeeperProfile(state, profile);
      fs.writeFileSync(path.join(dirs.profile, "auth.json"), "{}", { mode: 0o600 });
      return { pCwd, dirs };
    };

    // 1. Fresh start with spec.model; server returns a DIFFERENT model -> reports returned model (never substitutes request!).
    const p1 = mkProfile("b".repeat(32));
    const openedDifferent = { ...open, cwd: p1.pCwd, model: "gpt-returned-actual", reasoningEffort: "high", thread: { ...thread, cwd: p1.pCwd } };
    const f1 = fixture({
      "config/read": { config, layers: [layers[0], { name: { type: "user", file: p1.dirs.profile + "/config.toml", profile: null }, config: {} }] },
      "account/read": { account: { type: "chatgpt" } }, "thread/start": openedDifferent, "thread/resume": { ...open, cwd: p1.pCwd, thread: { ...thread, cwd: p1.pCwd } },
      "thread/read": { thread: openedDifferent.thread }, "thread/name/set": {}
    });
    const baseSpec: WorkerSpec = {
      harness: "codex", worker_id: "keeper-m1", state_dir: state, cwd: p1.pCwd, env: [], model: "gpt-requested",
      permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" },
      keeper: { alias: "m1", profile_id: "b".repeat(32), remote_control: false }
    };
    const s1 = new CodexKeeperSession(baseSpec, f1.request);
    expect(await s1.open()).toEqual({
      threadId: "owned",
      threadModel: "gpt-returned-actual",
      threadModelSource: "observed",
      threadEffort: "high"
    });
    const startParams = f1.calls.find(([m]) => m === "thread/start")![1] as Record<string, unknown>;
    expect(startParams.model).toBe("gpt-requested");
    s1.close();

    // 2. Exact same-thread resume with spec.model ONLY -> MUST NOT pass spec.model on thread/resume; missing response model -> unknown!
    const s1Resume = new CodexKeeperSession({ ...baseSpec, resume_session_id: "owned" }, f1.request);
    expect(await s1Resume.open()).toEqual({
      threadId: "owned",
      threadModel: null,
      threadModelSource: "unknown",
      threadEffort: null
    });
    const resumeParams1 = f1.calls.filter(([m]) => m === "thread/resume")[0]![1] as Record<string, unknown>;
    expect("model" in resumeParams1).toBe(false);
    s1Resume.close();

    // 3. Resume with explicit model_override passes it; model_override_reset takes precedence over model_override and spec.model!
    const s1Override = new CodexKeeperSession({ ...baseSpec, resume_session_id: "owned", model_override: "gpt-override" }, f1.request);
    await s1Override.open();
    const resumeParams2 = f1.calls.filter(([m]) => m === "thread/resume")[1]![1] as Record<string, unknown>;
    expect(resumeParams2.model).toBe("gpt-override");
    s1Override.close();

    const s1Reset = new CodexKeeperSession({ ...baseSpec, resume_session_id: "owned", model_override: "gpt-override", model_override_reset: true }, f1.request);
    await s1Reset.open();
    const resumeParams3 = f1.calls.filter(([m]) => m === "thread/resume")[2]![1] as Record<string, unknown>;
    expect("model" in resumeParams3).toBe(false);
    s1Reset.close();

    // 4. Fresh start with model_override_reset omits model even when spec.model and model_override are set, and invalid returned model becomes unknown.
    const p2 = mkProfile("c".repeat(32));
    const openedBadModel = { ...open, cwd: p2.pCwd, model: "bad\u0007model", thread: { ...thread, cwd: p2.pCwd } };
    const f2 = fixture({
      "config/read": { config, layers: [layers[0], { name: { type: "user", file: p2.dirs.profile + "/config.toml", profile: null }, config: {} }] },
      "account/read": { account: { type: "chatgpt" } }, "thread/start": openedBadModel,
      "thread/read": { thread: openedBadModel.thread }, "thread/name/set": {}
    });
    const s2 = new CodexKeeperSession({
      ...baseSpec, worker_id: "keeper-m2", cwd: p2.pCwd, model: "gpt-requested", model_override: "gpt-override", model_override_reset: true,
      keeper: { alias: "m2", profile_id: "c".repeat(32), remote_control: false }
    }, f2.request);
    expect(await s2.open()).toEqual({
      threadId: "owned",
      threadModel: null,
      threadModelSource: "unknown",
      threadEffort: null
    });
    const startParams2 = f2.calls.find(([m]) => m === "thread/start")![1] as Record<string, unknown>;
    expect("model" in startParams2).toBe(false);
    s2.close();

    // 4b. S04: Fresh start with spec.model actually present in outgoing thread/start and NEITHER result.model NOR thread.model returned -> unknown (never substitutes request!).
    const p2b = mkProfile("e".repeat(32));
    const openedNoModel = { ...open, cwd: p2b.pCwd, thread: { ...thread, cwd: p2b.pCwd } };
    const f2b = fixture({
      "config/read": { config, layers: [layers[0], { name: { type: "user", file: p2b.dirs.profile + "/config.toml", profile: null }, config: {} }] },
      "account/read": { account: { type: "chatgpt" } }, "thread/start": openedNoModel,
      "thread/read": { thread: openedNoModel.thread }, "thread/name/set": {}
    });
    const s2b = new CodexKeeperSession({
      ...baseSpec, worker_id: "keeper-m2b", cwd: p2b.pCwd, model: "gpt-requested",
      keeper: { alias: "m2b", profile_id: "e".repeat(32), remote_control: false }
    }, f2b.request);
    expect(await s2b.open()).toEqual({
      threadId: "owned",
      threadModel: null,
      threadModelSource: "unknown",
      threadEffort: null
    });
    expect((f2b.calls.find(([m]) => m === "thread/start")![1] as Record<string, unknown>).model).toBe("gpt-requested");
    s2b.close();

    // 4c. S05: Fresh start with top-level result.model omitted and ONLY thread.model supplied -> observed from thread.model!
    const p2c = mkProfile("f".repeat(32));
    const openedThreadOnly = {
      ...open, cwd: p2c.pCwd, reasoningEffort: "medium",
      thread: { ...thread, cwd: p2c.pCwd, model: "gpt-from-thread" }
    };
    const f2c = fixture({
      "config/read": { config, layers: [layers[0], { name: { type: "user", file: p2c.dirs.profile + "/config.toml", profile: null }, config: {} }] },
      "account/read": { account: { type: "chatgpt" } }, "thread/start": openedThreadOnly,
      "thread/read": { thread: openedThreadOnly.thread }, "thread/name/set": {}
    });
    const s2c = new CodexKeeperSession({
      ...baseSpec, worker_id: "keeper-m2c", cwd: p2c.pCwd, model: "gpt-requested",
      keeper: { alias: "m2c", profile_id: "f".repeat(32), remote_control: false }
    }, f2c.request);
    expect(await s2c.open()).toEqual({
      threadId: "owned",
      threadModel: "gpt-from-thread",
      threadModelSource: "observed",
      threadEffort: "medium"
    });
    s2c.close();

    // 5. Rejection from thread/start propagates immediately with zero fallback/retry and zero extra discovery calls.
    const p3 = mkProfile("d".repeat(32));
    const calls3: string[] = [];
    const baseF3 = fixture({
      "config/read": { config, layers: [layers[0], { name: { type: "user", file: p3.dirs.profile + "/config.toml", profile: null }, config: {} }] },
      "account/read": { account: { type: "chatgpt" } }
    });
    const rejectingRequest = async (method: string, params: Record<string, unknown>) => {
      calls3.push(method);
      if (method === "thread/start") throw new Error("Unsupported model requested");
      return baseF3.request(method, params);
    };
    const s3 = new CodexKeeperSession({
      ...baseSpec, worker_id: "keeper-m3", cwd: p3.pCwd, model: "gpt-unsupported",
      keeper: { alias: "m3", profile_id: "d".repeat(32), remote_control: false }
    }, rejectingRequest);
    await expect(s3.open()).rejects.toThrow("Unsupported model requested");
    expect(calls3.filter(m => m === "thread/start")).toHaveLength(1);
    expect(calls3.filter(m => m === "model/list")).toHaveLength(0);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});
