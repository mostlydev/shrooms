import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  AuthModeError, StartProtocolError, TransientStartError,
  type Capabilities, type Harness, type HarnessAdapter, type SpawnedProcess, type WorkerEvent, type WorkerHandle, type WorkerSpec
} from "../src/server/adapter.js";
import { ClaudeAdapter } from "../src/server/adapters/claude.js";
import { CodexAdapter } from "../src/server/adapters/codex.js";
import { GrokAdapter } from "../src/server/adapters/grok.js";
import { BOOT_STAGGER_MS, Server, type ProcessLivenessReader, type ServerOptions } from "../src/server/daemon.js";
import { holdKind } from "../src/server/hold-remedy.js";
import { heldWorkerNoticeText } from "../src/server/room-bridge.js";
import { readTurnLog, workerTurnLogPath } from "../src/server/turn-log.js";
import { TalkingStickService } from "../src/service.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { headlessWhoLines, routeHeadlessWorkers, workerState } from "../src/cli/chat-server.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const OP = "human:operator";

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class SimulatedHandle implements WorkerHandle {
  readonly pid: number;
  readonly processStartedAt: string;
  readonly pgid: number;
  readonly generation: number;
  private listeners: Array<(event: WorkerEvent) => void> = [];
  stopped = false;
  constructor(readonly spec: WorkerSpec, generation: number, pid: number, private session: string) {
    this.generation = generation;
    this.pid = pid;
    this.pgid = pid;
    this.processStartedAt = `started-${pid}`;
  }
  sessionId(): string | null { return this.session; }
  onEvent(listener: (event: WorkerEvent) => void): void { this.listeners.push(listener); }
  emit(event: WorkerEvent): void { for (const listener of this.listeners) listener(event); }
  async submit(): Promise<"accepted"> { return "accepted"; }
  async interrupt(): Promise<"not_busy"> { return "not_busy"; }
  async answerApproval(): Promise<void> {}
  async probe(): Promise<"alive" | "gone"> { return this.stopped ? "gone" : "alive"; }
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const listener of this.listeners) listener({ type: "exited", code: 0, signal: null });
  }
}

type StartOutcome =
  | { kind: "ok"; session?: string; delayMs?: number }
  | { kind: "error"; error: Error; spawnFirst?: boolean };

class ScriptedAdapter implements HarnessAdapter {
  readonly calls: Array<{ workerId: string; generation: number; resume?: string; at: number }> = [];
  readonly handles = new Map<string, SimulatedHandle>();
  readonly livePids = new Set<number>();
  inFlight = 0;
  maxInFlight = 0;
  private scripts = new Map<string, StartOutcome[]>();

  constructor(readonly harness: Harness, private readonly now: () => number, private readonly allocPid: () => number) {}

  capabilities(): Capabilities {
    return { prompt: true, resume: true, interrupt: true, approvals: true };
  }

  queue(workerId: string, ...outcomes: StartOutcome[]): void {
    const existing = this.scripts.get(workerId) ?? [];
    existing.push(...outcomes);
    this.scripts.set(workerId, existing);
  }

  async start(spec: WorkerSpec, generation: number, onSpawn: (process: SpawnedProcess) => void): Promise<WorkerHandle> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.calls.push({ workerId: spec.worker_id, generation, resume: spec.resume_session_id, at: this.now() });
    try {
      const next = this.scripts.get(spec.worker_id)?.shift() ?? { kind: "ok" as const };
      if (next.kind === "error") {
        if (next.spawnFirst) {
          const pid = this.allocPid();
          this.livePids.add(pid);
          onSpawn({ pid, processStartedAt: `started-${pid}`, pgid: pid });
          // Most failures stop their child before throwing; leave livePids untouched
          // only when a test injects a custom liveness reader to prove fail-closed.
          this.livePids.delete(pid);
        }
        throw next.error;
      }
      if (next.delayMs) await new Promise((resolve) => setTimeout(resolve, next.delayMs));
      const pid = this.allocPid();
      this.livePids.add(pid);
      const child = { pid, processStartedAt: `started-${pid}`, pgid: pid };
      onSpawn(child);
      const session = spec.resume_session_id ?? next.session ?? `${this.harness}-${spec.worker_id}-s1`;
      const handle = new SimulatedHandle(spec, generation, pid, session);
      this.handles.set(spec.worker_id, handle);
      const origStop = handle.stop.bind(handle);
      handle.stop = async () => {
        this.livePids.delete(pid);
        await origStop();
      };
      return handle;
    } finally {
      this.inFlight--;
    }
  }
}

/**
 * Reusable simulated-restart harness for G9 slices. Runs multiple workers on
 * a real SQLite ServerStore with deterministic fake time and clean stop ->
 * fresh Server instance restarts (never touching the live machine server).
 */
function createRestartHarness(options: {
  processLiveness?: ProcessLivenessReader;
  serverOptions?: Partial<ServerOptions>;
} = {}) {
  const root = makeTempDir("tt-restart-survival-");
  const project = path.join(root, "repo");
  fs.mkdirSync(project, { recursive: true });
  const store = new ServerStore(serverDatabasePath(root));
  cleanup.push(() => store.close());

  let clock = Date.parse("2026-12-05T06:00:00.000Z");
  const now = () => new Date(clock);
  const advance = (ms: number) => { clock += ms; };

  let nextPid = 5000;
  const allocPid = () => ++nextPid;
  const claude = new ScriptedAdapter("claude", () => clock, allocPid);
  const codex = new ScriptedAdapter("codex", () => clock, allocPid);
  const grok = new ScriptedAdapter("grok", () => clock, allocPid);
  const adapters = { claude, codex, grok };

  const defaultLiveness: ProcessLivenessReader = (pid) =>
    claude.livePids.has(pid) || codex.livePids.has(pid) || grok.livePids.has(pid) ? "alive" : "gone";

  let server: Server | null = null;
  const boot = (overrides: Partial<ServerOptions> = {}): Server => {
    server = new Server({
      store,
      adapters,
      processLiveness: options.processLiveness ?? defaultLiveness,
      now,
      retryJitter: () => 0.5, // deterministic midpoint: delay == exact base backoff
      ...options.serverOptions,
      ...overrides
    });
    server.reconcileStartup();
    return server;
  };

  const shutdown = async () => {
    if (!server) return;
    await server.shutdown();
    server = null;
  };
  cleanup.push(() => shutdown());

  const addWorker = (workerId: string, harness: "claude" | "codex" | "grok") => {
    const permissions = harness === "codex"
      ? { harness: "codex" as const, sandbox: "workspace-write" as const, approval: "on-request" as const }
      : { harness, mode: "default" as const };
    store.addWorker({ worker_id: workerId, harness, cwd: project, permissions, env: [] }, OP, now().toISOString());
  };

  /** Runs ticks advancing the fake clock until no due work or nextStartDelay remains (bounded). */
  const settle = async (maxSteps = 40): Promise<number> => {
    if (!server) throw new Error("Server not booted.");
    let steps = 0;
    while (steps < maxSteps) {
      const delay = await server.tick();
      steps++;
      if (delay === null) break;
      advance(Math.max(1, delay));
    }
    return steps;
  };

  return { root, project, store, adapters, now, advance, boot, shutdown, addWorker, settle };
}

describe("G9 Slice 1: simulated restart survival", () => {
  test("survives a simulated reboot with serialized boot pacing and transient startup retries inside one generation", async () => {
    const h = createRestartHarness({ serverOptions: { startRetryBaseMs: 2_000, startRetryLimit: 3 } });
    h.addWorker("w-claude", "claude");
    h.addWorker("w-codex", "codex");
    h.addWorker("w-grok", "grok");

    // Boot #1: all 3 start cleanly, one at a time, recording their sessions.
    const s1 = h.boot();
    await h.settle();
    expect(s1.handle("w-claude")?.sessionId()).toBe("claude-w-claude-s1");
    expect(s1.handle("w-codex")?.sessionId()).toBe("codex-w-codex-s1");
    expect(s1.handle("w-grok")?.sessionId()).toBe("grok-w-grok-s1");
    expect(Math.max(h.adapters.claude.maxInFlight, h.adapters.codex.maxInFlight, h.adapters.grok.maxInFlight)).toBe(1);

    // Simulate machine restart: stop server #1 cleanly.
    await h.shutdown();

    // Queue boot-storm transient failures for server #2:
    // - Claude auth status probe times out twice, then passes.
    // - Grok ACP session/resume times out once, then passes.
    // - Codex resumes on the first try.
    h.adapters.claude.queue(
      "w-claude",
      { kind: "error", error: new TransientStartError("auth_probe_failed", "auth status timed out") },
      { kind: "error", error: new TransientStartError("auth_probe_failed", "auth status timed out") },
      { kind: "ok" }
    );
    h.adapters.grok.queue(
      "w-grok",
      { kind: "error", spawnFirst: true, error: new TransientStartError("start_timeout", "ACP request is unconfirmed.", { method: "session/resume", phase: "uncertain" }) },
      { kind: "ok" }
    );

    const s2 = h.boot();
    // Tick 1: only w-claude starts (serialized limit = 1); it fails transiently -> state = "retrying", frees slot.
    await s2.tick();
    expect(s2.handle("w-claude")).toBeUndefined();
    expect(h.store.worker("w-claude")?.hold_reason).toBeNull();
    expect(h.store.latestGeneration("w-claude")).toMatchObject({ generation: 2, state: "retrying", pid: null, session_id: "claude-w-claude-s1" });

    // Chat and snapshot surface "retrying" clearly, never falsely "held".
    const midWorkers = readServerWorkers(h.store.db);
    const claudeMid = midWorkers.find((w) => w.worker_id === "w-claude")!;
    expect(workerState(claudeMid, "running")).toEqual({ state: "retrying", held: null, blocked: false, remedy: null });

    // Settle remaining ticks across boot stagger and retry backoffs.
    h.advance(BOOT_STAGGER_MS);
    await h.settle();

    // Every worker resumed its exact saved session with ZERO generation churn (all at gen 2!).
    expect(s2.handle("w-claude")?.generation).toBe(2);
    expect(s2.handle("w-claude")?.sessionId()).toBe("claude-w-claude-s1");
    expect(s2.handle("w-codex")?.generation).toBe(2);
    expect(s2.handle("w-codex")?.sessionId()).toBe("codex-w-codex-s1");
    expect(s2.handle("w-grok")?.generation).toBe(2);
    expect(s2.handle("w-grok")?.sessionId()).toBe("grok-w-grok-s1");

    const genCounts = h.store.db.prepare<[], { worker_id: string; n: number }>(
      "SELECT worker_id, COUNT(*) AS n FROM generations GROUP BY worker_id ORDER BY worker_id"
    ).all();
    expect(genCounts).toEqual([
      { worker_id: "w-claude", n: 2 },
      { worker_id: "w-codex", n: 2 },
      { worker_id: "w-grok", n: 2 }
    ]);

    // Verify exponential backoff delays were audited with sanitized RPC metadata.
    const retryAudits = h.store.db.prepare<[], { worker_id: string; detail: string }>(
      "SELECT worker_id, detail FROM audit WHERE action = 'start_retry' ORDER BY id"
    ).all().map((row) => ({ worker_id: row.worker_id, ...JSON.parse(row.detail) }));
    expect(retryAudits).toEqual([
      expect.objectContaining({ worker_id: "w-claude", generation: 2, attempt: 1, max_attempts: 3, kind: "auth_probe_failed", delay_ms: 2_000 }),
      expect.objectContaining({ worker_id: "w-claude", generation: 2, attempt: 2, max_attempts: 3, kind: "auth_probe_failed", delay_ms: 4_000 }),
      expect.objectContaining({ worker_id: "w-grok", generation: 2, attempt: 1, max_attempts: 3, kind: "start_timeout", delay_ms: 2_000,
        rpc: { method: "session/resume", phase: "uncertain" } })
    ]);
  });

  test("exhausting transient startup retries holds with accurate transient hold reasons and keeps the saved session", async () => {
    const h = createRestartHarness({ serverOptions: { startRetryBaseMs: 1_000, startRetryLimit: 2 } });
    h.addWorker("w-claude", "claude");
    h.addWorker("w-grok", "grok");

    // Seed an existing session on w-grok so we verify retry exhaustion holds as start_timeout, NOT resume_failed.
    h.store.recordGeneration({
      worker_id: "w-grok", generation: 1, pid: 111, process_started_at: "old", pgid: 111,
      session_id: "grok-saved-session", state: "idle", started_at: h.now().toISOString()
    });
    h.store.endGeneration("w-grok", 1, h.now().toISOString(), { reason: "stopped" });

    for (let i = 0; i < 3; i++) {
      h.adapters.claude.queue("w-claude", {
        kind: "error",
        error: new TransientStartError("auth_probe_failed", "claude auth status timed out")
      });
      h.adapters.grok.queue("w-grok", {
        kind: "error",
        spawnFirst: true,
        error: new TransientStartError("start_timeout", "ACP request is unconfirmed.", { method: "session/resume", phase: "uncertain" })
      });
    }

    const server = h.boot();
    await h.settle();

    expect(h.store.worker("w-claude")?.hold_reason).toBe("auth_check_failed");
    expect(h.store.worker("w-grok")?.hold_reason).toBe("start_timeout");
    expect(holdKind("auth_check_failed")).toBe("transient");
    expect(holdKind("start_timeout")).toBe("transient");
    expect(h.adapters.claude.calls).toHaveLength(3); // 1 initial + 2 retries
    expect(h.adapters.grok.calls).toHaveLength(3);
    // Only ONE generation row used for all 3 attempts!
    expect(h.store.latestGeneration("w-claude")?.generation).toBe(1);
    expect(h.store.latestGeneration("w-grok")?.generation).toBe(2);
    expect(h.store.latestGeneration("w-grok")?.session_id).toBe("grok-saved-session");

    const workers = readServerWorkers(h.store.db);
    expect(workers.find((w) => w.worker_id === "w-claude")).toMatchObject({
      hold_reason: "auth_check_failed",
      hold_kind: "transient",
      start_error: "Subscription auth check could not complete after retries.",
      start_remedy: "Run tt server resume w-claude to retry with the same conversation."
    });
    expect(workers.find((w) => w.worker_id === "w-grok")).toMatchObject({
      hold_reason: "start_timeout",
      hold_kind: "transient",
      start_rpc: { method: "session/resume", phase: "uncertain" },
      start_error: "Startup handshake timed out after retries (session/resume).",
      start_remedy: "Run tt server resume w-grok to retry with the same conversation."
    });

    // Operator resumes w-grok without --fresh -> continues the exact saved session!
    h.store.setDesired("w-grok", "running", OP, h.now().toISOString(), true);
    await h.settle();
    expect(server.handle("w-grok")?.sessionId()).toBe("grok-saved-session");
  });

  test("definite auth failures and protocol resume rejections hold immediately with zero retries and sanitized metadata", async () => {
    const h = createRestartHarness({ serverOptions: { startRetryBaseMs: 500, startRetryLimit: 3 } });
    h.addWorker("w-claude", "claude");
    h.addWorker("w-codex", "codex");

    h.store.recordGeneration({
      worker_id: "w-codex", generation: 1, pid: 222, process_started_at: "old", pgid: 222,
      session_id: "codex-saved-thread", state: "idle", started_at: h.now().toISOString()
    });
    h.store.endGeneration("w-codex", 1, h.now().toISOString(), { reason: "stopped" });

    h.adapters.claude.queue("w-claude", {
      kind: "error",
      error: new AuthModeError("wrong_auth_mode", "API key detected")
    });
    h.adapters.codex.queue("w-codex", {
      kind: "error",
      spawnFirst: true,
      error: new StartProtocolError("Codex rejected the protocol request.", {
        method: "thread/resume", code: -32603, phase: "rejected"
      })
    });

    h.boot();
    await h.settle();

    expect(h.adapters.claude.calls).toHaveLength(1);
    expect(h.adapters.codex.calls).toHaveLength(1);
    expect(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'start_retry'").get()).toEqual({ n: 0 });
    expect(h.store.worker("w-claude")?.hold_reason).toBe("wrong_auth_mode");
    expect(h.store.worker("w-codex")?.hold_reason).toBe("resume_failed");

    const codexStatus = readServerWorkers(h.store.db).find((w) => w.worker_id === "w-codex")!;
    expect(codexStatus).toMatchObject({
      hold_reason: "resume_failed",
      hold_kind: "operator",
      start_rpc: { method: "thread/resume", code: -32603, phase: "rejected" },
      start_error: "Resume rejected (thread/resume, code -32603).",
      start_remedy: "Run tt server restart w-codex --fresh (starts a new conversation and drops saved session context)."
    });

    // Chat /who and held-worker notice both carry sanitized method/code + plain context-loss note.
    const chatView = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [codexStatus] }, {
      membersForSession: () => [],
      memberAlive: () => false,
      roomForPath: (cwd) => ({ room_path: cwd, room_id: null })
    });
    expect(headlessWhoLines(chatView.workers, (id) => id)[0]).toContain("Resume rejected (thread/resume, code -32603).");
    expect(headlessWhoLines(chatView.workers, (id) => id)[0]).toContain("drops saved session context");

    const notice = heldWorkerNoticeText({
      worker_id: "w-codex", generation: 2, hold_reason: "resume_failed", cwd: h.project, rpc: codexStatus.start_rpc
    });
    expect(notice).toContain("resume_failed (thread/resume, code -32603)");
    expect(notice).toContain("Starting fresh drops the saved conversation context.");
  });

  test.each(["alive", "unknown"] as const)("fails closed and refuses retry when a failed child is %s", async (liveness) => {
    const h = createRestartHarness({
      processLiveness: () => liveness,
      serverOptions: { startRetryBaseMs: 100, startRetryLimit: 3 }
    });
    h.addWorker("w-grok", "grok");
    h.adapters.grok.queue("w-grok", {
      kind: "error",
      spawnFirst: true,
      error: new TransientStartError("start_timeout", "ACP request is unconfirmed.", { method: "initialize", phase: "uncertain" })
    });

    const server = h.boot();
    await server.tick();

    expect(h.adapters.grok.calls).toHaveLength(1);
    expect(h.store.worker("w-grok")?.hold_reason).toBe(liveness === "alive" ? "prior_generation_alive" : "prior_generation_unknown");
    expect(h.store.latestGeneration("w-grok")?.ended_at).toBeNull();
    expect(h.store.db.prepare("SELECT action FROM audit WHERE action = 'start_retry_blocked'").get()).toEqual({ action: "start_retry_blocked" });
    expect(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'start_retry'").get()).toEqual({ n: 0 });
  });

  test("hard daemon crash during retrying (pid null) closes cleanly on restart while starting (pid null) stays fail-closed", async () => {
    const h = createRestartHarness();
    h.addWorker("w-retrying", "claude");
    h.addWorker("w-starting", "claude");

    // Simulate a prior daemon crashing while w-retrying was sleeping between retries (child confirmed gone)
    // and w-starting was mid-spawn (child unknown).
    h.store.recordGeneration({
      worker_id: "w-retrying", generation: 1, pid: null, process_started_at: null, pgid: null,
      session_id: "saved-retrying-session", state: "retrying", started_at: h.now().toISOString()
    });
    h.store.recordGeneration({
      worker_id: "w-starting", generation: 1, pid: null, process_started_at: null, pgid: null,
      session_id: "saved-starting-session", state: "starting", started_at: h.now().toISOString()
    });

    const server = h.boot();
    expect(h.store.worker("w-retrying")?.hold_reason).toBeNull();
    expect(h.store.latestGeneration("w-retrying")?.ended_at).not.toBeNull();
    expect(h.store.worker("w-starting")?.hold_reason).toBe("prior_generation_unknown");

    await h.settle();
    expect(server.handle("w-retrying")?.sessionId()).toBe("saved-retrying-session");
    expect(server.handle("w-starting")).toBeUndefined();
  });

  test("real Grok fixture rejection audits sanitized (method, code, phase) without leaking raw payloads", async () => {
    const root = makeTempDir("tt-restart-grok-rpc-");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const adapter = new GrokAdapter({
      command: process.execPath,
      argsPrefix: [fileURLToPath(new URL("./fixtures/grok-stdio.cjs", import.meta.url))],
      startTimeoutMs: 500,
      home: path.join(root, "user-grok-default")
    });
    const store = new ServerStore(serverDatabasePath(root));
    cleanup.push(() => store.close());
    store.addWorker({
      worker_id: "w-grok", harness: "grok", cwd: root,
      permissions: { harness: "grok", mode: "default" },
      resume_session_id: "already-open",
      env: [{ name: "FIXTURE_HARNESS", from: "literal", value: "grok" }]
    }, OP, "2026-12-05T06:00:00.000Z");

    const server = new Server({ store, adapters: { grok: adapter }, stateDir, processLiveness: () => "gone" });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    await server.tick();

    expect(store.worker("w-grok")?.hold_reason).toBe("resume_failed");
    const status = readServerWorkers(store.db)[0];
    expect(status.start_rpc).toMatchObject({ method: "session/resume", phase: "rejected" });
    expect(typeof status.start_rpc?.code).toBe("number");
    const audit = store.db.prepare<[], { detail: string }>("SELECT detail FROM audit WHERE action = 'start_protocol_error'").get();
    expect(JSON.parse(audit!.detail).rpc).toEqual(status.start_rpc);
  });

  test("real Codex fixture rejection audits sanitized (method, code, phase) without leaking raw error text", async () => {
    const root = makeTempDir("tt-restart-codex-rpc-");
    const adapter = new CodexAdapter({
      command: process.execPath,
      argsPrefix: [fileURLToPath(new URL("./fixtures/codex-app-server.cjs", import.meta.url))],
      startTimeoutMs: 500,
      home: path.join(root, "codex-home")
    });
    const store = new ServerStore(serverDatabasePath(root));
    cleanup.push(() => store.close());
    store.addWorker({
      worker_id: "w-codex", harness: "codex", cwd: root,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      resume_session_id: "missing",
      env: []
    }, OP, "2026-12-05T06:00:00.000Z");

    const server = new Server({ store, adapters: { codex: adapter }, processLiveness: () => "gone" });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    await server.tick();

    expect(store.worker("w-codex")?.hold_reason).toBe("resume_failed");
    const status = readServerWorkers(store.db)[0];
    expect(status.start_rpc).toEqual({ method: "thread/resume", code: -32600, phase: "rejected" });
    expect(status.start_error).toBe("Resume rejected (thread/resume, code -32600).");
    expect(status.start_remedy).toContain("drops saved session context");
    const audit = store.db.prepare<[], { detail: string }>("SELECT detail FROM audit WHERE action = 'start_protocol_error'").get();
    expect(JSON.parse(audit!.detail).rpc).toEqual({ method: "thread/resume", code: -32600, phase: "rejected" });
    // Raw harness error text must never leak into audit or generation exit_json.
    expect(audit!.detail).not.toContain("no rollout found");
    expect(store.latestGeneration("w-codex")?.exit_json ?? "").not.toContain("no rollout found");
  });

  test("real Claude adapter auth status timeout fails closed as TransientStartError without spawning the worker", async () => {
    const root = makeTempDir("tt-restart-claude-timeout-");
    const trace = path.join(root, "trace.jsonl");
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      argsPrefix: ["-e", "if (process.argv[1] === 'auth') { setTimeout(() => {}, 5000); } else { require('node:fs').writeFileSync(process.env.TRACE_FILE, 'spawned'); }"],
      authTimeoutMs: 80,
      startTimeoutMs: 500
    });
    await expect(adapter.start({
      worker_id: "w-claude", harness: "claude", cwd: root,
      permissions: { harness: "claude", mode: "default" },
      env: [{ name: "TRACE_FILE", from: "literal", value: trace }]
    }, 1, () => {})).rejects.toMatchObject({ name: "TransientStartError", kind: "auth_probe_failed" });
    expect(fs.existsSync(trace)).toBe(false);
  });

  test("pausing during an in-flight retry keeps the live child generation unended for crash reconciliation", async () => {
    const h = createRestartHarness({ serverOptions: { startRetryBaseMs: 0, tickWaitMs: 20 } });
    h.addWorker("w1", "claude");
    h.adapters.claude.queue("w1", { kind: "error", error: new TransientStartError("start_timeout", "timeout") });
    const adapter = h.adapters.claude;
    const original = adapter.start.bind(adapter);
    let finish!: () => void;
    const release = new Promise<void>((resolve) => { finish = resolve; });
    let livePid: number | undefined;
    adapter.start = async (spec, generation, onSpawn) => {
      const handle = await original(spec, generation, (child) => { livePid = child.pid; onSpawn(child); });
      await release;
      return handle;
    };
    const server = h.boot();
    try {
      await server.tick();
      await server.tick();
      expect(livePid).toBeDefined();
      expect(h.store.latestGeneration("w1")).toMatchObject({ generation: 1, ended_at: null, pid: livePid });
      h.store.setDesired("w1", "paused", OP, h.now().toISOString());
      await server.tick();
      // Live child must stay unended while in-flight so a crash cannot lose the startup fence.
      expect(h.store.latestGeneration("w1")).toMatchObject({ generation: 1, ended_at: null, pid: livePid });
    } finally {
      finish();
    }
  });

  test("an explicit restart --fresh bounds transient startup retries within one generation", async () => {
    const h = createRestartHarness({ serverOptions: { startRetryBaseMs: 2_000, startRetryLimit: 1 } });
    h.addWorker("w1", "claude");
    const first = h.boot();
    await first.tick();
    await h.shutdown();

    h.store.requestRestart("w1", true, OP, h.now().toISOString());
    const fail = { kind: "error" as const, error: new TransientStartError("auth_probe_failed", "timeout") };
    h.adapters.claude.queue("w1", fail, fail, fail);
    const second = h.boot();
    await second.tick();
    h.advance(2_000);
    await second.tick();

    expect(h.adapters.claude.calls.map((call) => call.generation)).toEqual([1, 2, 2]);
    expect(h.store.worker("w1")?.hold_reason).toBe("auth_check_failed");
    expect(h.store.latestGeneration("w1")?.session_id).toBeNull();
  });

  test("a definite initialize rejection on a resumed worker holds as protocol_error and preserves the saved session", async () => {
    const h = createRestartHarness();
    h.addWorker("w1", "codex");
    const first = h.boot();
    await first.tick();
    const savedSession = first.handle("w1")!.sessionId();
    await h.shutdown();

    h.adapters.codex.queue("w1", {
      kind: "error",
      spawnFirst: true,
      error: new StartProtocolError("Codex rejected the protocol request.", {
        method: "initialize", code: -32601, phase: "rejected"
      })
    });
    const server = h.boot();
    await server.tick();

    expect(h.store.worker("w1")?.hold_reason).toBe("protocol_error");
    expect(h.store.latestGeneration("w1")?.session_id).toBe(savedSession);
    const status = readServerWorkers(h.store.db)[0];
    expect(status).toMatchObject({
      hold_reason: "protocol_error",
      hold_kind: "operator",
      start_rpc: { method: "initialize", code: -32601, phase: "rejected" },
      start_error: "Startup protocol request rejected (initialize, code -32601)."
    });
    expect(status.start_remedy).not.toContain("--fresh");
    const notice = heldWorkerNoticeText({
      worker_id: "w1", generation: 2, hold_reason: "protocol_error", cwd: h.project, rpc: status.start_rpc
    });
    expect(notice).toContain("protocol_error (initialize, code -32601)");
    expect(notice).not.toContain("--fresh");
    expect(notice).not.toContain("Starting fresh drops");
  });

  test("a superseded older fresh retry completing must not consume a newer restart --fresh", async () => {
    const h = createRestartHarness({ serverOptions: { startRetryBaseMs: 0, tickWaitMs: 20 } });
    h.addWorker("w1", "claude");
    const server = h.boot();
    h.store.requestRestart("w1", true, OP, h.now().toISOString());
    h.adapters.claude.queue("w1", { kind: "error", error: new TransientStartError("start_timeout", "timeout") });
    await server.tick();
    expect(h.store.latestGeneration("w1")?.state).toBe("retrying");

    const adapter = h.adapters.claude;
    const original = adapter.start.bind(adapter);
    let finish!: () => void;
    const release = new Promise<void>((resolve) => { finish = resolve; });
    adapter.start = async (spec, generation, onSpawn) => {
      const handle = await original(spec, generation, onSpawn);
      await release;
      return handle;
    };
    await server.tick();
    h.store.requestRestart("w1", true, OP, h.now().toISOString());
    finish();
    await new Promise((resolve) => setImmediate(resolve));

    expect(h.store.worker("w1")).toMatchObject({ restart_next: 1, fresh_next: 1, hold_reason: null });
    adapter.start = original;
    await server.tick();
    expect(h.adapters.claude.calls.map((call) => call.resume)).toEqual([undefined, undefined, undefined]);
    expect(server.handle("w1")?.generation).toBe(2);
  });

  test("a definite failure from a superseded retry must not hold a newer restart", async () => {
    const h = createRestartHarness({ serverOptions: { startRetryBaseMs: 0, tickWaitMs: 20 } });
    h.addWorker("w1", "claude");
    const server = h.boot();
    h.adapters.claude.queue("w1", { kind: "error", error: new TransientStartError("auth_probe_failed", "timeout") });
    await server.tick();

    let finish!: () => void;
    const release = new Promise<void>((resolve) => { finish = resolve; });
    h.adapters.claude.start = async () => {
      await release;
      throw new AuthModeError("wrong_auth_mode", "old start rejected");
    };
    await server.tick();
    h.store.requestRestart("w1", true, OP, h.now().toISOString());
    finish();
    await new Promise((resolve) => setImmediate(resolve));

    expect(h.store.worker("w1")).toMatchObject({ restart_next: 1, fresh_next: 1, hold_reason: null });
    expect(h.store.latestGeneration("w1")?.ended_at).not.toBeNull();
  });
});

test("G11 S1 distinguishes quiet tools and quiet model time, and starts observation cleanly after a reboot", async () => {
  const h = createRestartHarness();
  const id = "w-watch";
  h.addWorker(id, "codex");
  h.boot();
  await h.settle();
  const handle = h.adapters.codex.handles.get(id)!;
  const started = h.now().toISOString();
  const current = () => readServerWorkers(h.store.db)[0].generation?.turn;
  const emit = (kind: "text" | "tool_started" | "tool_output" | "tool_ended" | "permission_requested" | "permission_resolved",
    item?: string, turn = "one") => handle.emit({ type: "activity", native_turn_id: turn, kind, activity_id: item });
  handle.emit({ type: "turn_started", native_turn_id: "one" });
  expect(current()).toEqual({ phase: "model", started_at: started, last_event_at: started });
  h.advance(2_000);
  emit("tool_started", "content-marker-one");
  emit("tool_started", "content-marker-two");
  h.advance(3_000);
  emit("permission_requested", "content-marker-permission");
  expect(current()?.phase).toBe("permission");
  emit("permission_resolved", "content-marker-permission");
  expect(current()?.phase).toBe("tool");
  h.advance(3_000);
  emit("tool_ended", "content-marker-one");
  emit("text", undefined, "old-turn");
  handle.emit({ type: "turn_completed", native_turn_id: "old-turn", outcome: "success" });
  expect(current()).toEqual({ phase: "tool", started_at: started, last_event_at: h.now().toISOString() });
  emit("tool_output", "content-marker-two");
  h.advance(9_000);
  const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: readServerWorkers(h.store.db) }, {
    membersForSession: () => [], memberAlive: () => false,
    roomForPath: (room_path) => ({ room_path, room_id: null })
  });
  expect(headlessWhoLines(view.workers, String, h.now())[0]).toContain("tool · turn 17s · last event 9s ago");
  expect(JSON.stringify(h.store.latestGeneration(id))).not.toContain("content-marker");
  expect(JSON.stringify(h.store.db.prepare("SELECT * FROM audit").all())).not.toContain("content-marker");
  emit("tool_ended", "content-marker-two");
  expect(current()).toEqual({ phase: "model", started_at: started, last_event_at: h.now().toISOString() });
  handle.emit({ type: "turn_completed", native_turn_id: "one", outcome: "success" });
  expect(current()).toBeUndefined();
  handle.emit({ type: "turn_started", native_turn_id: "two" });
  await h.shutdown();
  expect(h.store.latestGeneration(id)).toMatchObject({ generation: 1, turn_started_at: null, turn_phase: null });
  h.boot();
  await h.settle();
  expect(h.store.latestGeneration(id)).toMatchObject({ generation: 2, turn_started_at: null, turn_phase: null });
  expect(current()).toBeUndefined();
});

test("G11 S2 appends turn output only to the private log across worker generations", async () => {
  const h = createRestartHarness();
  const id = "w-watch-log";
  const dataDir = path.join(h.root, "room-data");
  const service = new TalkingStickService({ dataDir });
  cleanup.push(() => service.close());
  const { room_id } = service.joinPath({ agent_id: "codex:fixture", context_path: h.project });
  h.addWorker(id, "codex");
  const boot = () => h.boot({ stateDir: h.root, bridge: createRoomBridge(service, { dataDir }) });
  boot();
  await h.settle();
  const first = h.adapters.codex.handles.get(id)!;
  const marker = "private fixture output / not a room event";
  const log = workerTurnLogPath(h.root, id);
  first.emit({ type: "turn_started", native_turn_id: "native-1" });
  first.emit({ type: "activity", native_turn_id: "native-1", kind: "tool_started", activity_id: "native-tool",
    detail: { tool: "fixture-tool", text: "fixture command" } });
  first.emit({ type: "activity", native_turn_id: "native-1", kind: "tool_output", activity_id: "native-tool", detail: { text: marker } });
  first.emit({ type: "activity", native_turn_id: "foreign", kind: "tool_output", detail: { text: "foreign-text" } });
  first.emit({ type: "turn_completed", native_turn_id: "native-1", outcome: "success" });
  expect(readTurnLog(log)?.events.map(e => e.text)).toEqual([undefined, "fixture command", marker, "success"]);
  expect(fs.readFileSync(log, "utf8")).not.toMatch(/foreign-text|native-tool|native-1/);
  expect(JSON.stringify(h.store.latestGeneration(id))).not.toContain(marker);
  expect(JSON.stringify(h.store.db.prepare("SELECT * FROM audit").all())).not.toContain(marker);
  expect(JSON.stringify(service.getRecentRoomEvents({ room_id, limit: 50 }))).not.toContain(marker);
  await h.shutdown();
  boot();
  await h.settle();
  const next = h.adapters.codex.handles.get(id)!;
  next.emit({ type: "turn_started", native_turn_id: "native-2" });
  expect(readTurnLog(log)?.events.map(e => e.turn)).toEqual([1, 1, 1, 1, 2]);
  next.emit({ type: "turn_completed", native_turn_id: "native-2", outcome: "success" });
  next.emit({ type: "turn_started", native_turn_id: "native-3" });
  expect(fs.readFileSync(log, "utf8")).not.toContain(marker);
});
