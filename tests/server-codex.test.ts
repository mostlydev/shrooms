import { CodexKeeperSession } from "../src/server/adapters/codex-keeper-session.js";
import { CodexKeeperTurn } from "../src/server/adapters/codex-keeper-turn.js";
import { keeperCodexFlags } from "../src/server/adapters/codex-keeper-policy.js";
import { createKeeperProfile, inspectKeeperProfile } from "../src/server/adapters/codex-keeper-profile.js";
import type { ManagedProcess } from "../src/server/adapters/process.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { CodexAdapter, resolveCodexExecutable } from "../src/server/adapters/codex.js";
import { workerEnvironment } from "../src/server/adapters/process.js";
import type { WorkerEvent, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { createSystemProcessInspector } from "../src/process-utils.js";
import { createProcessEvidence, readProcessStartEvidence, readSupervisedSession } from "../src/server-process-evidence.js";
import { Server } from "../src/server/daemon.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { TalkingStickCommands, TalkingStickService, createSystemNativeWakeTransport } from "../src/index.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { startIntakeServer } from "../src/server/intake.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) { if (Date.now() > deadline) throw new Error("Protocol fixture did not settle."); await new Promise(r => setTimeout(r, 5)); }
}
function fixture(mode = "") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-codex-adapter-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = path.join(root, "trace.jsonl");
  const spec: WorkerSpec = { worker_id: "w1", harness: "codex", cwd: root,
    permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
    env: [{ name: "FIXTURE_MODE", from: "literal", value: mode }, { name: "FIXTURE_TRACE", from: "literal", value: trace }],
    server_env: { TALKING_STICK_DATA_DIR: path.join(root, "data"), TT_SERVER_ENDPOINT: "/tmp/test.sock#w1@1", TT_SERVER_TOKEN: "delivery" },
    state_dir: path.join(root, "state") };
  // Never the real ~/.codex in a test.
  const home = path.join(root, "user-codex");
  const adapter = new CodexAdapter({ command: process.execPath,
    argsPrefix: [fileURLToPath(new URL("./fixtures/codex-app-server.cjs", import.meta.url))], requestTimeoutMs: 100, startTimeoutMs: 500, home });
  const events: WorkerEvent[] = [];
  const spawned: number[] = [];
  const start = async (signal?: AbortSignal): Promise<WorkerHandle> => {
    const handle = await adapter.start(spec, 1, child => { spawned.push(child.pid); }, signal);
    cleanup.push(() => handle.stop(100)); handle.onEvent(event => events.push(event)); return handle;
  };
  const messages = () => fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  return { root, trace, spec, adapter, events, spawned, start, messages, home };
}

describe("worker environments", () => {
  test("a crashed daemon's stale process file cannot identify a new generation", () => {
    const { root } = fixture();
    const evidence = createProcessEvidence({ stateDir: root, workerId: "w1", generation: 1,
      harness: "codex", endpoint: "/tmp/owned.sock#w1@1", token: "old-token" });
    evidence.record({ pid: 123, processStartedAt: "old-start" });
    const env = { TT_SERVER_PROCESS_FILE: evidence.file,
      TT_SERVER_ENDPOINT: "/tmp/owned.sock#w1@1", TT_SERVER_TOKEN: "old-token" };
    expect(readProcessStartEvidence(env, "codex", 123)).toBe("old-start");
    expect(readProcessStartEvidence({ ...env, TT_SERVER_TOKEN: "new-token" }, "codex", 123)).toBeNull();
    expect(readProcessStartEvidence({ ...env, TT_SERVER_ENDPOINT: "/tmp/owned.sock#w1@2" }, "codex", 123)).toBeNull();
    expect(readProcessStartEvidence(env, "codex", 456)).toBeNull();
    if (process.platform !== "win32") {
      expect(fs.statSync(evidence.file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(evidence.file)).mode & 0o777).toBe(0o700);
    }
    evidence.clear(); expect(readProcessStartEvidence(env, "codex", 123)).toBeNull();
  });
  test.skipIf(process.platform === "win32")("resolves an official npm wrapper to its native binary and skips version-manager shims", () => {
    const { root } = fixture();
    const shim = path.join(root, "shims"), npm = path.join(root, "npm"), pkg = path.join(root, "package");
    fs.mkdirSync(shim); fs.mkdirSync(npm); fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "mise"), "shim"); fs.symlinkSync(path.join(root, "mise"), path.join(shim, "codex"));
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex" }));
    fs.writeFileSync(path.join(pkg, "bin/codex.js"), "#!/usr/bin/env node\n");
    fs.symlinkSync(path.join(pkg, "bin/codex.js"), path.join(npm, "codex"));
    const triple = process.platform === "darwin" ? `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`
      : `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-musl`;
    const native = path.join(pkg, "vendor", triple, "bin/codex");
    fs.mkdirSync(path.dirname(native), { recursive: true }); fs.writeFileSync(native, "native", { mode: 0o700 });
    expect(resolveCodexExecutable({ PATH: [shim, npm].join(path.delimiter) })).toBe(fs.realpathSync(native));
    fs.rmSync(native);
    expect(() => resolveCodexExecutable({ PATH: npm })).toThrow("CODEX_EXECUTABLE");
  });
  test.skipIf(process.platform === "win32")("unwraps a minimal shell exec wrapper and skips dispatchers or stateful scripts", () => {
    const { root } = fixture();
    const dispatcherDir = path.join(root, "dispatcher");
    const pkgBinDir = path.join(root, "usr-bin");
    const nativeDir = path.join(root, "usr-lib");
    const spacedDir = path.join(root, "dir with spaces");
    fs.mkdirSync(dispatcherDir);
    fs.mkdirSync(pkgBinDir);
    fs.mkdirSync(nativeDir);
    fs.mkdirSync(spacedDir);

    const fakeElf = path.join(nativeDir, "codex");
    fs.writeFileSync(fakeElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), { mode: 0o700 });
    const spacedElf = path.join(spacedDir, "codex");
    fs.writeFileSync(spacedElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), { mode: 0o700 });

    // Omarchy-style relative dispatcher is skipped so PATH falls through to the package wrapper.
    const dispatcher = path.join(dispatcherDir, "codex");
    fs.writeFileSync(dispatcher, "#!/bin/bash\nexec omarchy-agent-account-exec codex \"$@\"\n", { mode: 0o700 });
    const archWrapper = path.join(pkgBinDir, "codex");
    fs.writeFileSync(archWrapper, `#!/bin/sh\n# Arch package wrapper\n\nexec ${fakeElf} -c check_for_update_on_startup=false "$@"\n`, { mode: 0o700 });

    expect(resolveCodexExecutable({ PATH: [dispatcherDir, pkgBinDir].join(path.delimiter) })).toBe(fs.realpathSync(fakeElf));
    expect(resolveCodexExecutable({ CODEX_EXECUTABLE: archWrapper })).toBe(fs.realpathSync(fakeElf));

    // Quoted paths with spaces and `/usr/bin/env bash` shebang resolve cleanly.
    const quotedDir = path.join(root, "quoted");
    fs.mkdirSync(quotedDir);
    fs.writeFileSync(path.join(quotedDir, "codex"), `#!/usr/bin/env bash\nexec "${spacedElf}" "$@"\n`, { mode: 0o700 });
    expect(resolveCodexExecutable({ PATH: quotedDir })).toBe(fs.realpathSync(spacedElf));
    for (const config of ["check_for_update_on_startup=false", "'check_for_update_on_startup=false'", '"check_for_update_on_startup=false"']) {
      fs.writeFileSync(path.join(quotedDir, "codex"), `#!/bin/sh\nexec '${spacedElf}' -c ${config} "$@"\n`, { mode: 0o700 });
      expect(resolveCodexExecutable({ PATH: quotedDir })).toBe(fs.realpathSync(spacedElf));
    }

    // Any wrapper with relative exec, env/shell logic, exec flags, expansions, redirection,
    // a second script hop, missing +x, or oversized body is rejected.
    const badDir = path.join(root, "bad");
    fs.mkdirSync(badDir);
    const badCodex = path.join(badDir, "codex");
    const assertRejected = (content: string, mode = 0o700) => {
      fs.writeFileSync(badCodex, content, { mode });
      fs.chmodSync(badCodex, mode);
      expect(() => resolveCodexExecutable({ PATH: badDir })).toThrow("CODEX_EXECUTABLE");
    };
    assertRejected("#!/bin/bash\nexec omarchy-agent-account-exec codex \"$@\"\n");
    assertRejected(`#!/bin/sh\nexport CODEX_HOME=/tmp/alt\nexec ${fakeElf} "$@"\n`);
    assertRejected(`#!/bin/sh\nCODEX_HOME=/tmp/alt exec ${fakeElf} "$@"\n`);
    assertRejected(`#!/bin/sh\nset -e\nexec ${fakeElf} "$@"\n`);
    assertRejected(`#!/bin/sh\nexec -a codex ${fakeElf} "$@"\n`);
    assertRejected(`#!/bin/sh\nexec ${fakeElf} "$@"\nexec ${fakeElf} "$@"\n`);
    assertRejected(`#!/bin/sh\nexec "${fakeElf}$EXTRA" "$@"\n`);
    assertRejected(`#!/bin/sh\nexec '${fakeElf}\`id\`' "$@"\n`);
    assertRejected(`#!/bin/sh\nexec ${fakeElf} "$@" >/dev/null\n`);
    assertRejected(`#!/bin/sh\nexec ${fakeElf} -c model_provider=corp --profile work "$@"\n`);
    assertRejected(`#!/bin/sh\nexec ${fakeElf} $CODEX_FLAGS "$@"\n`);
    assertRejected(`#!/bin/sh\nexec ${fakeElf} login\n`);
    assertRejected(`#!/bin/sh\nexec ${fakeElf} 'oops "$@"\n`);
    assertRejected(`#!/bin/sh\nexec ${fakeElf}\n`);
    assertRejected(`#!/bin/sh\nexec '${spacedElf}'\n`);
    const globNative = path.join(nativeDir, "codex*");
    fs.copyFileSync(fakeElf, globNative);
    assertRejected(`#!/bin/sh\nexec ${globNative} "$@"\n`);
    expect(resolveCodexExecutable({ PATH: [badDir, pkgBinDir].join(path.delimiter) })).toBe(fs.realpathSync(fakeElf));
    assertRejected(`#!/bin/sh\nexec ${archWrapper} "$@"\n`);
    assertRejected(`#!/bin/sh\nexec ${fakeElf} "$@"\n`, 0o644);
    assertRejected(`#!/bin/sh\n#${"x".repeat(4100)}\nexec ${fakeElf} "$@"\n`);
  });
  test("starts empty apart from required HOME/PATH, explicit refs, and protected runtime env", async () => {
    const f = fixture();
    f.spec.env.push({ name: "API_KEY", from: "inherit" }, { name: "TALKING_STICK_DATA_DIR", from: "literal", value: "wrong" });
    const env = await workerEnvironment(f.spec, { HOME: "/safe/home", PATH: "/safe/bin", API_KEY: "private", OTHER_SECRET: "absent", TT_ROOM: "wrong", CODEX_THREAD_ID: "wrong" });
    expect(env).toMatchObject({ HOME: "/safe/home", PATH: "/safe/bin", API_KEY: "private", TALKING_STICK_DATA_DIR: f.spec.server_env!.TALKING_STICK_DATA_DIR });
    expect(env.OTHER_SECRET).toBeUndefined(); expect(env.TT_ROOM).toBeUndefined(); expect(env.CODEX_THREAD_ID).toBeUndefined();
    f.spec.env.push({ name: "CODEX_THREAD_ID", from: "inherit" });
    expect(() => workerEnvironment(f.spec)).toThrow("identity marker");
    const legacy = { ...f.spec, env: [{ name: "EXTRA", from: "keychain", service: "tt-worker" } as unknown as WorkerSpec["env"][number]] };
    expect(() => workerEnvironment(legacy)).toThrow("EXTRA uses a source that is no longer supported");
  });
});

describe.skipIf(process.platform === "win32")("owned Codex app-server", () => {
  test("journals ownership before initialize, starts without a prompt, and pins permissions and data access", async () => {
    const f = fixture(); const h = await f.start();
    expect(f.spawned).toEqual([h.pid]); expect(h.pgid).toBe(h.pid);
    expect(f.messages().filter(m => m.method === "turn/start")).toHaveLength(0);
    const start = f.messages().find(m => m.method === "thread/start");
    expect(start.params).toMatchObject({ sandbox: "workspace-write", approvalPolicy: "on-request",
      config: { "sandbox_workspace_write.writable_roots": [f.spec.server_env!.TALKING_STICK_DATA_DIR] } });
    expect(f.events).toContainEqual({ type: "session", session_id: "owned-thread" });
    expect(await h.probe()).toBe("alive");
    // The user's own CODEX_HOME, with their subscription login: nothing private is created.
    expect(f.messages().find(m => m.startup)?.startup).toEqual({ CODEX_HOME: f.home });
    expect(fs.existsSync(path.join(f.spec.state_dir!, "workers/w1/codex"))).toBe(false);
    expect(fs.existsSync(f.home)).toBe(false);
    expect(fs.existsSync(path.join(f.spec.server_env!.TALKING_STICK_DATA_DIR, "server"))).toBe(false);
  });
  test.each([undefined, "native-old"])("a keeper cannot use ordinary adapter settings, resume %s", async resume => {
    const f = fixture();
    f.spec.keeper = { alias: "atlas", remote_control: false };
    f.spec.resume_session_id = resume;
    await expect(f.start()).rejects.toThrow(/private profile/);
    expect(f.spawned).toHaveLength(0);
  });
  test("names a fresh member thread once before the first turn", async () => {
    const f = fixture();
    const handle = await f.start();
    const names = () => f.messages().filter(m => m.method === "thread/name/set");
    expect(names().map(m => m.params)).toEqual([{ threadId: "owned-thread", name: "w1" }]);
    expect(f.messages().some(m => m.method === "turn/start")).toBe(false);
    for (const text of ["fast", "second"]) {
      expect(await handle.submit({ input_id: text, text, mode: "start_turn" })).toBe("accepted");
    }
    expect(names()).toHaveLength(1);
  });
  test.each(["", "My custom title", "atlas"])("resume preserves title %j without a naming RPC", async title => {
    const f = fixture();
    f.spec.resume_session_id = "native-old";
    f.spec.env.push({ name: "FIXTURE_TITLE", from: "literal", value: title });
    const handle = await f.start();
    expect(handle.sessionId()).toBe("native-old");
    expect(f.messages().some(m => ["thread/name/set", "thread/start", "turn/start"].includes(m.method))).toBe(false);
  });
  test.each(["title-rejected", "title-timeout"])("naming failure %s leaves the original session usable", async mode => {
    const f = fixture(mode);
    const handle = await f.start();
    expect(handle.sessionId()).toBe("owned-thread");
    expect(await handle.submit({ input_id: "only", text: "fast", mode: "start_turn" })).toBe("accepted");
    for (const method of ["thread/start", "thread/name/set", "turn/start"]) {
      expect(f.messages().filter(m => m.method === method)).toHaveLength(1);
    }
  });
  test("binds only its own conversation: pending at spawn, then the started or resumed thread", async () => {
    const f = fixture();
    const env = (file: string) => ({ TT_SERVER_PROCESS_FILE: file,
      TT_SERVER_ENDPOINT: f.spec.server_env!.TT_SERVER_ENDPOINT, TT_SERVER_TOKEN: f.spec.server_env!.TT_SERVER_TOKEN });
    const file = path.join(f.spec.state_dir!, "workers/w1/process-1.json");
    let atSpawn: unknown;
    const h = await f.adapter.start(f.spec, 1, () => { atSpawn = readSupervisedSession(env(file)); });
    cleanup.push(() => h.stop(100));
    // No thread in the process is a member before the worker's own is bound.
    expect(atSpawn).toEqual({ harness: "codex", session: null });
    expect(readSupervisedSession(env(file))).toEqual({ harness: "codex", session: "owned-thread" });
    expect(readSupervisedSession({ ...env(file), TT_SERVER_TOKEN: "other" })).toBeNull();
    expect(readProcessStartEvidence(env(file), "codex", h.pid)).toBe(h.processStartedAt);

    const resumed = fixture(); resumed.spec.resume_session_id = "native-old";
    await resumed.start();
    expect(readSupervisedSession(env(path.join(resumed.spec.state_dir!, "workers/w1/process-1.json"))))
      .toEqual({ harness: "codex", session: "native-old" });
  });
  test("older evidence binds no conversation", () => {
    const { root } = fixture();
    const evidence = createProcessEvidence({ stateDir: root, workerId: "w1", generation: 1,
      harness: "codex", endpoint: "/tmp/owned.sock#w1@1", token: "token" });
    evidence.record({ pid: 123, processStartedAt: "start" });
    const env = { TT_SERVER_PROCESS_FILE: evidence.file, TT_SERVER_ENDPOINT: "/tmp/owned.sock#w1@1", TT_SERVER_TOKEN: "token" };
    expect(readSupervisedSession(env)).toBeNull();
    evidence.bindSession("thread-a");
    expect(readSupervisedSession(env)).toEqual({ harness: "codex", session: "thread-a" });
    expect(readProcessStartEvidence(env, "codex", 123)).toBe("start");
  });
  test("accepts an explicitly unrestricted thread with approvals disabled", async () => {
    const f = fixture();
    f.spec.permissions = { harness: "codex", sandbox: "danger-full-access", approval: "never" };
    await f.start();
    expect(f.messages().find(m => m.method === "thread/start").params).toMatchObject({
      sandbox: "danger-full-access", approvalPolicy: "never"
    });
  });

  test("a missing executable holds the worker after the first failed attempt", async () => {
    const { root, spec } = fixture();
    spec.env = [{ name: "CODEX_EXECUTABLE", from: "literal", value: path.join(root, "missing") }];
    const store = new ServerStore(serverDatabasePath(root));
    cleanup.push(() => store.close());
    store.addWorker(spec, "codex:test", "t");
    const server = new Server({ store, adapters: { codex: new CodexAdapter() }, processLiveness: () => "gone" });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    await server.tick();
    await server.tick();
    expect(store.worker("w1")?.hold_reason).toBe("start_failed");
    expect(store.latestGeneration("w1")).toMatchObject({ generation: 1, pid: null, state: "dead" });
  });

  test("idle input wakes again and a completion before the RPC reply stays complete", async () => {
    const f = fixture(); const h = await f.start();
    expect(await h.submit({ input_id: "a", text: "fast", mode: "start_turn" })).toBe("accepted");
    expect(f.events).toContainEqual({ type: "turn_completed", native_turn_id: "turn-1", outcome: "success" });
    expect(await h.submit({ input_id: "b", text: "second", mode: "start_turn" })).toBe("accepted");
    await until(() => f.events.some(e => e.type === "turn_completed" && e.native_turn_id === "turn-2"));
  });
  test("steers the exact active turn and confirms interruption from completion, never the RPC ack", async () => {
    const f = fixture(); const h = await f.start();
    await h.submit({ input_id: "a", text: "busy", mode: "start_turn" });
    expect(await h.submit({ input_id: "b", text: "steer", mode: "steer" })).toBe("accepted");
    expect(f.messages().find(m => m.method === "turn/steer").params.expectedTurnId).toBe("turn-1");
    expect(await h.interrupt()).toBe("interrupted"); expect(await h.interrupt()).toBe("not_busy");
    const uncertain = fixture("unconfirmed-interrupt"); const other = await uncertain.start();
    await other.submit({ input_id: "a", text: "busy", mode: "start_turn" });
    expect(await other.interrupt()).toBe("unconfirmed");
  });
  test("preserves request id zero, clears cancelled approvals and never grants session-wide permissions", async () => {
    const f = fixture(); const h = await f.start();
    await h.submit({ input_id: "a", text: "approval", mode: "start_turn" });
    await until(() => f.events.some(e => e.type === "approval_requested"));
    const request = f.events.find(e => e.type === "approval_requested") as Extract<WorkerEvent, { type: "approval_requested" }>;
    expect(request.native_request_id).toBe("n:0");
    expect(JSON.parse(request.detail)).toMatchObject({ method: expect.stringMatching(/requestApproval$/), params: expect.any(Object) });
    expect(await h.answerApproval(request.native_request_id, "deny")).toBe("decline");
    await until(() => f.events.some(e => e.type === "approval_resolved"));
    expect(f.messages().find(m => m.id === 0)).toEqual({ id: 0, result: { decision: "decline" } });
    await expect(h.answerApproval(request.native_request_id, "allow")).rejects.toThrow("no longer pending");
  });
  test("legacy Codex requests without a choice list still receive decline", async () => {
    const f = fixture("legacy-approval"); const h = await f.start();
    await h.submit({ input_id: "a", text: "approval", mode: "start_turn" });
    await until(() => f.events.some(e => e.type === "approval_requested"));
    expect(await h.answerApproval("n:0", "deny")).toBe("decline");
    await until(() => f.messages().some(m => m.id === 0));
    expect(f.messages().filter(m => m.id === 0)).toEqual([{ id: 0, result: { decision: "decline" } }]);
  });

  test.each(["cancel-only", "no-refusal", "decline-preferred"] as const)("restricted Codex approval: %s", async mode => {
    const f = fixture(mode);
    const dataDir = path.join(f.root, "data");
    const hostId = "test-host";
    const operator = "human:op:chat:1";
    const agent = "codex:worker";
    const socketPath = path.join(dataDir, "intake.sock");
    const service = new TalkingStickService({ dataDir, hostId, processLivenessChecker: () => "alive",
      nativeWakeTransport: createSystemNativeWakeTransport() });
    cleanup.push(() => service.close());
    const store = new ServerStore(serverDatabasePath(dataDir));
    cleanup.push(() => store.close());
    const bridge = createRoomBridge(service, { dataDir, hostId });
    const server = new Server({ store, adapters: { codex: f.adapter }, processLiveness: () => "alive", bridge, socketPath, dataDir });
    let env: WorkerSpec["server_env"];
    const start = f.adapter.start.bind(f.adapter);
    f.adapter.start = (spec, ...args) => { env = spec.server_env; return start(spec, ...args); };
    const intake = await startIntakeServer(socketPath, message => server.acceptIntake(message));
    cleanup.push(() => intake.close());
    cleanup.push(() => server.shutdown());
    store.addWorker(f.spec, operator, "t");
    server.reconcileStartup();
    await server.tick();
    const gen = store.latestGeneration("w1")!;
    const roomId = service.joinPath({ agent_id: operator, context_path: f.root }).room_id;
    const meta = { host_id: hostId, pid: gen.pid!, process_started_at: gen.process_started_at!,
      session_kind: "harness_cli" as const, display_name: "codex", harness_name: "codex" as const,
      harness_session_id: "harness:owned-thread", harness_host_id: hostId, harness_pid: gen.pid!,
      harness_process_started_at: gen.process_started_at! };
    service.joinPath({ agent_id: agent, context_path: f.root, process_metadata: meta });
    new TalkingStickCommands(service).registerNativeWakeEndpoints({ agent_id: agent, process_metadata: meta },
      { room_id: roomId, env: env!, host_id: hostId });
    const notices = () => service.db.prepare("SELECT * FROM room_events WHERE event_type = 'worker_approval_denied'").all() as
      Array<{ event_seq: number; to_agent_id: string; payload_json: string }>;

    await server.submit("w1", "approval", "start_turn", operator);
    await until(() => store.recentApprovals()[0]?.answer_status === (mode === "no-refusal" ? "failed" : "delivered"));
    const approvalId = store.recentApprovals()[0].approval_id;
    if (mode === "no-refusal") {
      await until(() => store.latestGeneration("w1")?.state === "dead");
      expect(store.worker("w1")?.hold_reason).toBe("deny_undelivered");
      expect(f.messages().filter(m => m.id === 0)).toEqual([]);
      expect(notices()).toEqual([]);
      return;
    }

    await until(() => store.latestGeneration("w1")?.state === "idle" && notices().length === 1);
    expect(f.messages().filter(m => m.id === 0)).toEqual([{ id: 0, result: { decision: mode === "cancel-only" ? "cancel" : "decline" } }]);
    expect(store.worker("w1")?.hold_reason).toBeNull();
    expect(store.latestGeneration("w1")?.pid).toBe(gen.pid);
    const notice = notices()[0];
    expect(notice.to_agent_id).toBe(agent);
    const data = JSON.parse(notice.payload_json);
    expect(data).toMatchObject({ approval_id: approvalId, body: expect.stringContaining("shell request refused") });
    expect(data.body.includes("turn cancellation requested")).toBe(mode === "cancel-only");
    expect(data.body).not.toContain("private-argument");
    const identity = { endpoint_address: env!.TT_SERVER_ENDPOINT, session_id: "owned-thread",
      pid: gen.pid!, process_started_at: gen.process_started_at!, approval_id: approvalId };
    bridge.recordWorkerApprovalDenied!({ ...identity, body: "duplicate" });
    bridge.recordWorkerApprovalDenied!({ ...identity, pid: gen.pid! + 1, approval_id: "wrong-process", body: "wrong" });
    expect(notices()).toHaveLength(1);
    await service.flushWakes();
    expect(f.messages().filter(m => m.method === "turn/start")).toHaveLength(1);
    expect(service.db.prepare("SELECT 1 FROM native_event_receipts WHERE event_seq = ?").get(notice.event_seq)).toBeUndefined();
    expect(service.db.prepare("SELECT 1 FROM keeper_deliveries WHERE event_seq = ?").get(notice.event_seq)).toBeUndefined();

    await service.sendMessageAndWake({ agent_id: operator, room_id: roomId, to_agent_id: agent, body: "ordinary next wake" });
    await service.flushWakes();
    await until(() => f.messages().filter(m => m.method === "turn/start").length === 2);
    const next = f.messages().filter(m => m.method === "turn/start")[1].params.input[0].text;
    expect(next).toContain("ordinary next wake");
    expect(next).toContain(data.body);
    expect(next.match(/shell request refused/g)).toHaveLength(1);
    expect(service.acknowledgeNativeDelivery({ agent_id: agent, token: /tt ack (\S+)/.exec(next)![1],
      harness_session_id: "harness:owned-thread", host_id: hostId }).status).toBe("acknowledged");
    expect(notices()).toHaveLength(1);
  });

  test("a completed steer links its journal input before reasserting the already known completion", async () => {
    const f = fixture(); const h = await f.start();
    await h.submit({ input_id: "a", text: "busy", mode: "start_turn" });
    expect(await h.submit({ input_id: "b", text: "finish-before-reply", mode: "steer" })).toBe("accepted");
    expect(f.events.slice(-2)).toEqual([
      { type: "input", input_id: "b", outcome: "accepted", native_turn_id: "turn-1" },
      { type: "turn_completed", native_turn_id: "turn-1", outcome: "success" }
    ]);
    expect(await h.submit({ input_id: "c", text: "next", mode: "start_turn" })).toBe("accepted");
  });
  test("an unacknowledged write stays uncertain and is never queued or repeated", async () => {
    const f = fixture("no-reply"); const h = await f.start();
    expect(await h.submit({ input_id: "a", text: "unknown", mode: "start_turn" })).toBe("uncertain");
    expect(f.messages().filter(m => m.method === "turn/start")).toHaveLength(1);
  });
  test.each(["malformed", "overflow", "unsafe"])("refuses %s and stops the owned child before rejecting", async mode => {
    const f = fixture(mode); await expect(f.start()).rejects.toThrow();
    expect(f.messages().some(m => m.method === "thread/name/set")).toBe(false);
    expect(f.spawned).toHaveLength(1);
    expect(createSystemProcessInspector().inspect(f.spawned[0])).toBeNull();
  });
  test("abort stops a child waiting in handshake", async () => {
    const f = fixture("hang-init"); const abort = new AbortController(); const pending = f.start(abort.signal);
    await until(() => f.spawned.length === 1); abort.abort();
    await expect(pending).rejects.toThrow(); expect(createSystemProcessInspector().inspect(f.spawned[0])).toBeNull();
  });
  test("resumes the exact owned session, refuses missing history, and drains stderr", async () => {
    const f = fixture("stderr"); f.spec.resume_session_id = "native-old"; const h = await f.start();
    expect(h.sessionId()).toBe("native-old"); expect(f.messages().some(m => m.method === "thread/start")).toBe(false);
    const missing = fixture(); missing.spec.resume_session_id = "missing";
    await expect(missing.start()).rejects.toThrow();
    expect(missing.messages().filter(m => m.method === "thread/start")).toHaveLength(0);
  });
  test.each(["api-key", "external-provider", "unknown-account"])("a start without a ChatGPT login (%s) is refused before any turn", async mode => {
    const f = fixture(mode);
    await expect(f.start()).rejects.toMatchObject({ name: "AuthModeError", reason: "wrong_auth_mode" });
    expect(f.messages().some(m => m.method === "turn/start")).toBe(false);
    expect(f.spawned).toHaveLength(1);
  });
  test.each([false, true])("missing auth waits without model discovery or a turn (resume=%s)", async resume => {
    const f = fixture("no-auth");
    if (resume) f.spec.resume_session_id = "owned-thread";
    const handle = await f.start();
    expect(f.events).toContainEqual({ type: "state", state: "auth_required" });
    // Wait for a second account/read round trip so any startup list is in the trace.
    expect(await handle.probe()).toBe("alive");
    expect(f.messages().filter(m => m.method === "account/read")).toHaveLength(2);
    expect(f.messages().some(m => m.method === "model/list" || m.method === "turn/start")).toBe(false);
    expect(f.events.filter(e => e.type === "model" && e.catalog)).toEqual([
      expect.objectContaining({ catalog: expect.objectContaining({ refresh_status: "pending", models: [] }) })
    ]);
  });
  test.each(["", "closed"])("reloads the same idle native session after unload without a new process or prompt (%s)", async mode => {
    const f = fixture(mode); const h = await f.start();
    await h.submit({ input_id: "a", text: "unload", mode: "start_turn" });
    await until(() => f.events.some(e => e.type === "state" && e.state === "disconnected"));
    expect(await h.submit({ input_id: "blocked", text: "blocked", mode: "start_turn" })).toBe("rejected");
    expect(await Promise.all([h.probe(), h.probe()])).toEqual(["alive", "alive"]);
    expect(f.messages().filter(m => m.method === "thread/resume")).toHaveLength(1);
    expect(f.messages().find(m => m.method === "thread/resume").params.threadId).toBe("owned-thread");
    expect(f.messages().filter(m => m.method === "thread/start")).toHaveLength(1);
    expect(f.messages().filter(m => m.method === "turn/start")).toHaveLength(1);
    expect(f.events.at(-1)).toEqual({ type: "state", state: "idle" });
    expect(await h.submit({ input_id: "b", text: "next", mode: "start_turn" })).toBe("accepted");
  });
  test.each(["unload-fail", "unload-stays-unloaded"])("a failed idle reload holds the server visibly and never retries or starts fresh (%s)", async mode => {
    const f = fixture(mode);
    const store = new ServerStore(serverDatabasePath(f.root)); cleanup.push(() => store.close());
    store.addWorker(f.spec, "human:test", "t");
    const server = new Server({ store, adapters: { codex: f.adapter }, processLiveness: () => "alive" });
    cleanup.push(() => server.shutdown()); server.reconcileStartup(); await server.tick();
    await server.submit("w1", "unload", "start_turn", "test");
    await until(() => store.latestGeneration("w1")?.state === "disconnected");
    await server.tick();
    expect(store.worker("w1")?.hold_reason).toBe("resume_failed");
    await server.tick();
    expect(f.messages().filter(m => m.method === "thread/resume")).toHaveLength(1);
    expect(f.messages().filter(m => m.method === "thread/start")).toHaveLength(1);
    await expect(server.submit("w1", "no replay", "start_turn", "test")).rejects.toThrow("not running");
  });
  test("unload with an unconfirmed active turn is held without resuming or replaying its input", async () => {
    const f = fixture(); const h = await f.start();
    await h.submit({ input_id: "a", text: "busy-unload", mode: "start_turn" });
    expect(await h.probe()).toBe("unknown");
    expect(f.events).toContainEqual({ type: "resume_failed" });
    expect(f.messages().some(m => m.method === "thread/resume")).toBe(false);
    expect(f.messages().filter(m => m.method === "turn/start")).toHaveLength(1);
  });
  test("a refused unsupported request is audited without leaving a synthetic awaiting_input state", async () => {
    const f = fixture("unsupported");
    const store = new ServerStore(serverDatabasePath(f.root)); cleanup.push(() => store.close());
    store.addWorker(f.spec, "human:test", "t");
    const server = new Server({ store, adapters: { codex: f.adapter }, processLiveness: () => "alive" });
    cleanup.push(() => server.shutdown()); server.reconcileStartup(); await server.tick();
    await until(() => !!store.db.prepare("SELECT 1 FROM audit WHERE action = 'native_request_refused'").get());
    // The refusal is written just after the event that audits it.
    await until(() => f.messages().some(m => m.id === 9));
    expect(store.latestGeneration("w1")?.state).toBe("idle");
    expect(f.messages().find(m => m.id === 9)).toMatchObject({ error: { code: -32601 } });
    expect((await server.submit("w1", "fast", "start_turn", "test")).outcome).toBe("accepted");
    expect(store.db.prepare("SELECT state FROM inputs").get()).toEqual({ state: "completed" });
  });
  test("stops the owned process group even when a child outlives its leader", async () => {
    const f = fixture("grandchild"); const h = await f.start();
    const pid = f.messages().find(m => m.grandchild)?.grandchild;
    expect(typeof pid).toBe("number");
    await h.stop(100);
    expect(createSystemProcessInspector().inspect(pid)).toBeNull();
  });
});

test.skipIf(process.platform === "win32")("review: Codex approval summaries escape bidi, C1 and zero-width controls", async () => {
  const f = fixture(); const handle = await f.start();
  await handle.submit({ input_id: "review", text: "busy", mode: "start_turn" });
  (handle as unknown as { receive(line: string): void }).receive(JSON.stringify({ id: 99,
    method: "item/commandExecution/requestApproval", params: { threadId: handle.sessionId(), turnId: "turn-1",
      command: "echo safe\u202eHIDDEN\u0085\u200b", availableDecisions: ["accept", "decline", "cancel"] } }));
  const event = f.events.find(e => e.type === "approval_requested") as Extract<WorkerEvent, {type:"approval_requested"}>;
  expect(event.detail).toContain("\\u202e");
  expect(event.summary).not.toMatch(/[\u202e\u0085\u200b]/);
});

test("selects turn detail without forwarding foreign frames", async () => {
  const f = fixture();
  const handle = await f.start();
  const { events } = f;
  await handle.submit({ input_id: "i-observe", text: "activity", mode: "start_turn" });
  await until(() => events.some(event => event.type === "turn_completed"));
  const activity = events.filter(event => event.type === "activity");
  expect(activity.map(event => [event.kind, event.native_turn_id, event.activity_id])).toEqual([
    ["text", "turn-1", undefined],
    ["tool_started", "turn-1", "tool-1"],
    ["tool_output", "turn-1", "tool-1"],
    ["tool_ended", "turn-1", "tool-1"]
  ]);
  expect(JSON.stringify(activity)).toContain("private-");
  expect(JSON.stringify(activity)).not.toContain("private-foreign");
  expect(activity.every(event => Object.keys(event).every(key =>
    ["type", "kind", "native_turn_id", "activity_id", "detail"].includes(key)))).toBe(true);
});

test("reports session_update for non-tool notifications, thread-scoped updates, and missing-id tool deltas during a turn", async () => {
  const f = fixture();
  const handle = await f.start();
  const { events } = f;
  await handle.submit({ input_id: "i-extra", text: "activity-extra", mode: "start_turn" });
  await until(() => events.some(event => event.type === "turn_completed"));
  const activity = events.filter(event => event.type === "activity");
  expect(activity.map(event => [event.kind, event.native_turn_id, event.activity_id])).toEqual([
    ["session_update", "turn-1", undefined],
    ["session_update", "turn-1", undefined],
    ["session_update", "turn-1", undefined],
    ["session_update", "turn-1", undefined],
    ["session_update", "turn-1", undefined],
    ["session_update", "turn-1", undefined],
    ["session_update", "turn-1", undefined]
  ]);
  expect(activity.every(event => event.detail === undefined)).toBe(true);
  expect(JSON.stringify(activity)).not.toContain("phantom-tool");
  expect(JSON.stringify(activity)).not.toContain("unattributed-secret");
  expect(events.filter(event => event.type === "request_refused")).toHaveLength(3);
});

test.each(["thread/closed", "thread/status/changed", "error", "turn/completed"])(
  "keeper aborts the pending answer on %s without ordinary catalog recovery", async method => {
    const f = fixture();
    const handle = await f.start();
    const threadId = handle.sessionId()!;
    // The ordinary fixture starts discovery asynchronously. Its rejected
    // model/list still publishes a catalog before we switch to keeper mode.
    await until(() => f.events.some(event => event.type === "model" && !!event.catalog));
    expect(f.messages().some(message => message.method === "model/list")).toBe(true);
    // Use the fixture RPC connection with an already submitted private turn.
    const session = new CodexKeeperSession(f.spec, async () => { throw new Error("unexpected RPC"); });
    const pending = new CodexKeeperTurn(threadId, "question");
    pending.accept("active", () => true);
    Object.assign(session, { pending });
    const rpc = Object.assign(handle, { keeperSession: session }) as unknown as { receive(line: string): void };
    const error = { message: "authentication required" };
    const notify = (id: string) => rpc.receive(JSON.stringify({ method, params: {
      threadId: id, status: { type: "notLoaded" }, error, turn: { id: "active", status: "failed", error }
    } }));
    notify("unrelated");
    expect(await Promise.race([pending.result, Promise.resolve("open")])).toBe("open");
    const before = f.messages().length;
    notify(threadId);
    expect(await Promise.race([pending.result, Promise.resolve("open")])).toBeNull();
    await expect(handle.refreshModelCatalog!()).rejects.toThrow("model/list:unsent");
    if (method === "error" || method === "turn/completed") {
      expect(f.events).toContainEqual({ type: "state", state: "auth_required" });
      expect(await handle.probe()).toBe("unknown");
    }
    expect(f.messages()).toHaveLength(before);
  });

test.skipIf(process.platform !== "darwin")(
  "CodexHandle.initialize emits observed keeper session, model, source and effort into daemon latestGeneration",
  async () => {
    const f = fixture();
    const seedHandle = await f.start();
    const CodexHandleCtor = seedHandle.constructor as new (
      spec: WorkerSpec,
      generation: number,
      options: { startTimeoutMs?: number }
    ) => WorkerHandle & {
      attach(child: ManagedProcess): void;
      receive(line: string): void;
      initialize(): Promise<void>;
    };

    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-codex-c01-")));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(stateDir, 0o700);
    const profileId = "c".repeat(32);
    const pCwd = createKeeperProfile(stateDir, profileId);
    const dirs = inspectKeeperProfile(stateDir, profileId);
    fs.writeFileSync(path.join(dirs.profile, "auth.json"), "{}", { mode: 0o600 });

    const flags = keeperCodexFlags();
    const features = flags.flatMap((name, i) => flags[i - 1] === "--disable" || flags[i - 1] === "--enable"
      ? [{ name, enabled: flags[i - 1] === "--enable" || name === "unified_exec" }] : []);
    const thread = { id: "thr-c01-obs", cwd: pCwd, status: { type: "idle" }, environments: [], model: "gpt-observed-c01" };
    const open = {
      thread, cwd: pCwd, reasoningEffort: "high",
      approvalPolicy: "on-request", approvalsReviewer: "user",
      instructionSources: [], runtimeWorkspaceRoots: [],
      sandbox: { type: "readOnly", networkAccess: false }
    };
    const pages: Record<string, unknown> = {
      initialize: {},
      "config/read": {
        config: { web_search: "disabled", cli_auth_credentials_store: "file" },
        layers: [
          { name: { type: "sessionFlags" }, config: {} },
          { name: { type: "user", file: path.join(dirs.profile, "config.toml"), profile: null }, config: {} }
        ]
      },
      "account/read": { account: { type: "chatgpt" } },
      "mcpServerStatus/list": { data: [], nextCursor: null },
      "app/list": { data: [], nextCursor: null },
      "plugin/list": { marketplaces: [], marketplaceLoadErrors: [], featuredPluginIds: [] },
      "experimentalFeature/list": { data: features, nextCursor: null },
      "thread/start": open,
      "thread/read": { thread },
      "thread/name/set": {}
    };
    const seenStartParams: Array<Record<string, unknown>> = [];

    const dataDir = path.join(root, "data");
    const service = new TalkingStickService({ dataDir, hostId: "host-c01", processLivenessChecker: () => "alive" });
    cleanup.push(() => service.close());
    const store = new ServerStore(serverDatabasePath(stateDir));
    cleanup.push(() => store.close());
    const server = new Server({
      store,
      stateDir,
      bridge: createRoomBridge(service, { dataDir, hostId: "host-c01" }),
      bootstrap: true,
      ownsKeeperServer: () => true,
      adapters: {
        codex: {
          harness: "codex",
          capabilities: () => ({ prompt: false, steer: false, interrupt: false, resume: true, approvals: false }),
          async start(spec, generation, onSpawn) {
            const handle = new CodexHandleCtor(spec, generation, { startTimeoutMs: 5_000 });
            let alive = true;
            const proc: ManagedProcess = {
              pid: 44101,
              pgid: 44101,
              processStartedAt: "2026-12-15T14:00:00Z",
              alive: () => alive,
              async write(line: string) {
                if (!alive) throw new Error("closed");
                const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
                if (msg.method === "thread/start" && msg.params) seenStartParams.push(msg.params);
                if (msg.id !== undefined && msg.method && msg.method in pages) {
                  queueMicrotask(() => handle.receive(JSON.stringify({ id: msg.id, result: pages[msg.method!] })));
                }
              },
              async stop() { alive = false; }
            };
            onSpawn({ pid: proc.pid, pgid: proc.pgid, processStartedAt: proc.processStartedAt });
            handle.attach(proc);
            await handle.initialize();
            return handle;
          }
        }
      },
      processLiveness: () => "alive",
      now: () => new Date("2026-12-15T14:00:00.000Z")
    });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();

    const keeperSpec: WorkerSpec = {
      worker_id: "keeper-c01",
      harness: "codex",
      cwd: pCwd,
      model: "gpt-requested-c01",
      permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" },
      env: [],
      keeper: { alias: "c01", profile_id: profileId, remote_control: false }
    };
    store.addWorker(keeperSpec, "human:op", "2026-12-15T14:00:00.000Z");
    await server.tick();
    await new Promise(r => setTimeout(r, 80));
    expect(store.worker("keeper-c01")?.hold_reason, JSON.stringify(store.auditRows("keeper-c01"))).toBeNull();
    await until(() => store.latestGeneration("keeper-c01")?.thread_model === "gpt-observed-c01");

    expect(seenStartParams).toHaveLength(1);
    expect(seenStartParams[0]!.model).toBe("gpt-requested-c01");
    expect(store.latestGeneration("keeper-c01")).toMatchObject({
      session_id: "thr-c01-obs",
      thread_model: "gpt-observed-c01",
      thread_model_source: "observed",
      thread_effort: "high"
    });
  }
);
