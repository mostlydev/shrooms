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
import { holdKind, STALE_HOLD_BOOT_COUNT } from "../src/server/hold-remedy.js";
import { createRoomBridge, heldWorkerChoices, heldWorkerDigestText, heldWorkerNoticeText } from "../src/server/room-bridge.js";
import { readTurnLog, workerTurnLogPath } from "../src/server/turn-log.js";
import { readServerWorkers, withRoomStaleness, workerTotals } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { headlessCounts, headlessWhoLines, routeHeadlessWorkers, workerState } from "../src/cli/chat-server.js";
import { TalkingStickService, type NativeWakeRequest } from "../src/index.js";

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

  const addWorker = (workerId: string, harness: "claude" | "codex" | "grok", cwd = project) => {
    const permissions = harness === "codex"
      ? { harness: "codex" as const, sandbox: "workspace-write" as const, approval: "on-request" as const }
      : { harness, mode: "default" as const };
    store.addWorker({ worker_id: workerId, harness, cwd, permissions, env: [] }, OP, now().toISOString());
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

  test.each(["auth_required", "wrong_auth_mode"] as const)("sign-in alone does not clear a %s hold", async (reason) => {
    const h = createRestartHarness();
    h.addWorker("w-claude", "claude");
    h.adapters.claude.queue("w-claude", { kind: "error", error: new AuthModeError(reason, "login needs repair") });
    const server = h.boot();
    await h.settle();
    expect(h.store.worker("w-claude")?.hold_reason).toBe(reason);

    // The next adapter start can authenticate, but a held worker is not retried automatically.
    h.adapters.claude.queue("w-claude", { kind: "ok" });
    h.advance(60_000);
    await h.settle();
    expect(h.adapters.claude.calls).toHaveLength(1);
    const worker = readServerWorkers(h.store.db)[0];
    expect(workerState(worker, "running").remedy).toMatch(/^sign in .*; after signing in, run tt server resume w-claude$/);

    h.store.setDesired("w-claude", "running", OP, h.now().toISOString(), true);
    await h.settle();
    expect(h.store.worker("w-claude")?.hold_reason).toBeNull();
    expect(server.handle("w-claude")?.sessionId()).toBe("claude-w-claude-s1");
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

describe("G9 Slice 3: stale holds and the post-boot keeper digest", () => {
  const KEEPER_HOST = "stale-host";

  /** The restart harness plus a room service, its bridge and keepers on codex_queue endpoints. */
  function withRooms(h: ReturnType<typeof createRestartHarness>) {
    const dataDir = path.join(h.root, "data");
    const requests: NativeWakeRequest[] = [];
    let keeperLiveness: "alive" | "gone" = "alive";
    const service = new TalkingStickService({ dataDir, hostId: KEEPER_HOST, now: h.now,
      processLivenessChecker: () => keeperLiveness,
      nativeWakeTransport: { deliver: (request) => {
        if (request.transport === "codex_queue" && !request.on_queue?.()) return { outcome: "failed", error: "not_admitted" };
        requests.push(request);
        return { outcome: "queued" };
      } } });
    cleanup.push(() => service.close());
    const folder = (name: string) => {
      const dir = path.join(h.root, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const room = (dir: string) => service.joinPath({ agent_id: "codex:member", context_path: dir }).room_id;
    const keeper = (alias: string, rooms: string[]) => {
      service.registerKeeper({ alias, agent_id: `codex:${alias}`, endpoint: { transport: "codex_queue", address: alias, secret: null,
        harness_session_id: `harness:${alias}`, host_id: KEEPER_HOST, pid: 4000 + alias.length, process_started_at: "exact start" } });
      for (const id of rooms) service.setRoomKeeper({ room_id: id, agent_id: OP, alias });
    };
    const bridge = createRoomBridge(service, { dataDir, hostId: KEEPER_HOST });
    const held = (id: string, cwd: string, reason: Parameters<ServerStore["hold"]>[1]) => {
      h.addWorker(id, "claude", cwd);
      h.store.hold(id, reason, h.now().toISOString());
    };
    const events = (roomId: string) => service.db.prepare<[string], { event_seq: number; payload_json: string }>(
      "SELECT event_seq, payload_json FROM room_events WHERE room_id = ? AND event_type = 'worker_held' ORDER BY event_seq").all(roomId);
    return { service, requests, folder, room, keeper, bridge, held, events,
      setKeeperLiveness: (value: "alive" | "gone") => { keeperLiveness = value; } };
  }

  test("stale rule: a missing folder with no prior hold is held and stale; a prior hold is kept and both are shown", async () => {
    const h = createRestartHarness();
    const gone = path.join(h.root, "gone");
    const goneHeld = path.join(h.root, "gone-held");
    fs.mkdirSync(gone);
    fs.mkdirSync(goneHeld);
    h.addWorker("w-plain", "claude", gone);
    h.addWorker("w-auth", "claude", goneHeld);
    h.store.hold("w-auth", "auth_required", "t");
    fs.rmSync(gone, { recursive: true });
    fs.rmSync(goneHeld, { recursive: true });

    const server = h.boot();
    await server.tick();
    expect(h.store.worker("w-plain")?.hold_reason).toBe("folder_missing");
    // A folder that disappears never overwrites the hold the worker already had.
    expect(h.store.worker("w-auth")?.hold_reason).toBe("auth_required");

    const [auth, plain] = readServerWorkers(h.store.db);
    expect(plain).toMatchObject({ hold_reason: "folder_missing", folder_missing: true, stale: true, stale_reason: "folder_missing" });
    expect(auth).toMatchObject({ hold_reason: "auth_required", folder_missing: true, stale: true, stale_reason: "folder_missing" });
    expect(workerState(auth, "running")).toEqual({ state: "held: auth_required", held: "auth_required", blocked: true,
      remedy: "restore the folder, then sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w-auth; or remove it: tt server stop w-auth, then tt server remove w-auth" });
    const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [auth] }, {
      membersForSession: () => [], memberAlive: () => false, roomForPath: () => ({ room_path: goneHeld, room_id: "room" }) });
    expect(headlessWhoLines(view.workers, (id) => id)[0]).toBe("w-auth (claude) · held: auth_required · not joined · " +
      "folder missing · stale: folder missing → restore the folder, then sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w-auth; " +
      "or remove it: tt server stop w-auth, then tt server remove w-auth");
  });

  test("stale rule: a held worker with no open room is room_missing; a folder that is gone still takes precedence", () => {
    const h = createRestartHarness();
    h.addWorker("w-held", "claude");
    h.addWorker("w-ok", "codex");
    h.store.hold("w-held", "resume_failed", "t");
    const workers = withRoomStaleness(readServerWorkers(h.store.db), () => false);
    expect(workers.find((w) => w.worker_id === "w-held")).toMatchObject({ stale: true, stale_reason: "room_missing" });
    // Only a held worker is stale for want of a room.
    expect(workers.find((w) => w.worker_id === "w-ok")).toMatchObject({ stale: false, stale_reason: null });
    // An unknown room answer never guesses room_missing.
    expect(withRoomStaleness(readServerWorkers(h.store.db), () => null).find((w) => w.worker_id === "w-held"))
      .toMatchObject({ stale: false, stale_reason: null });
    fs.rmSync(h.project, { recursive: true });
    expect(withRoomStaleness(readServerWorkers(h.store.db), () => false).find((w) => w.worker_id === "w-held"))
      .toMatchObject({ hold_reason: "resume_failed", stale_reason: "folder_missing" });
  });

  test("stale rule: held across STALE_HOLD_BOOT_COUNT startups is stale, and the count resets when the hold clears", async () => {
    expect(STALE_HOLD_BOOT_COUNT).toBe(2);
    const h = createRestartHarness();
    h.addWorker("w1", "claude");
    h.addWorker("w2", "claude");
    h.store.hold("w1", "auth_required", "t");
    h.store.hold("w2", "crash_loop", "t");
    const status = (id: string) => readServerWorkers(h.store.db).find((w) => w.worker_id === id)!;

    h.boot();
    expect(status("w1")).toMatchObject({ hold_boot_count: 1, stale: false, stale_reason: null });
    await h.shutdown();
    h.boot();
    expect(status("w1")).toMatchObject({ hold_boot_count: 2, stale: true, stale_reason: "held_across_restarts" });
    expect(workerState(status("w1"), "running").remedy)
      .toBe("sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w1; or remove it: tt server stop w1, then tt server remove w1");

    // Resume clears the hold, and the count with it; a new hold starts again from zero.
    h.store.setDesired("w1", "running", OP, "t", true);
    expect(h.store.worker("w1")).toMatchObject({ hold_reason: null, hold_boot_count: 0 });
    // A restart clears it too.
    h.store.requestRestart("w2", true, OP, "t");
    expect(h.store.worker("w2")).toMatchObject({ hold_reason: null, hold_boot_count: 0 });
    h.store.hold("w1", "auth_required", "t");
    expect(status("w1")).toMatchObject({ hold_boot_count: 0, stale: false });
    await h.shutdown();
    h.boot();
    expect(status("w1")).toMatchObject({ hold_boot_count: 1, stale: false });
  });

  test("a hold the server releases by itself resets the count: folder restored", async () => {
    const h = createRestartHarness();
    const dir = path.join(h.root, "away");
    h.addWorker("w1", "claude", dir);
    let server = h.boot();
    await server.tick();
    expect(h.store.worker("w1")?.hold_reason).toBe("folder_missing");
    await h.shutdown();
    server = h.boot();
    expect(h.store.worker("w1")?.hold_boot_count).toBe(1);
    fs.mkdirSync(dir);
    await server.tick();
    expect(h.store.worker("w1")).toMatchObject({ hold_reason: null, hold_boot_count: 0 });
  });

  test("running totals never count held, paused or folder-missing workers", async () => {
    const h = createRestartHarness();
    h.addWorker("w-run", "claude");
    h.addWorker("w-held", "claude");
    h.addWorker("w-paused", "claude");
    h.addWorker("w-gone", "claude", path.join(h.root, "missing"));
    h.store.hold("w-held", "auth_required", "t");
    h.store.setDesired("w-paused", "paused", OP, "t");
    const workers = readServerWorkers(h.store.db);
    expect(workerTotals(workers)).toEqual({ total: 4, running: 1, held: 1, stale: 1, folder_missing: 1, paused: 1, stopped: 0 });
    const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers }, {
      membersForSession: () => [], memberAlive: () => false, roomForPath: (cwd) => ({ room_path: cwd, room_id: "room" }) });
    expect(headlessCounts(view.workers)).toEqual({ headless: 1, blocked: 2, held: 1, stale: 1, missing: 1 });
  });

  test("after a restart each keeper gets one digest for all its held workers; a later hold is announced alone", async () => {
    const h = createRestartHarness();
    const r = withRooms(h);
    const [a, b, c, d] = ["a", "b", "c", "d"].map(r.folder);
    const [roomA, roomB, roomC, roomD] = [a, b, c, d].map(r.room);
    r.keeper("alpha", [roomA, roomB]);
    r.keeper("beta", [roomC]);
    r.held("a-auth", a, "auth_required");
    r.held("a-fresh", a, "resume_failed");
    r.held("b-crash", b, "crash_loop");
    r.held("c-boot", c, "bootstrap_failed");
    r.held("d-nokeeper", d, "crash_loop");
    // Its folder vanishes while it is held: the hold stays, the digest says both.
    const vanishing = r.folder("b/sub");
    r.held("b-gone", vanishing, "auth_required");
    fs.rmSync(vanishing, { recursive: true });
    // Two healthy workers: boot pacing starts them one at a time.
    h.addWorker("ok-1", "claude", a);
    h.addWorker("ok-2", "codex", c);

    const server = h.boot({ bridge: r.bridge, bootDigest: true });
    // Nothing goes out before the first tick has checked folders.
    expect(await server.noticeHolds()).toBe(0);
    await server.tick();
    // ok-2 still waits its turn in the start stagger, so the digest waits too.
    expect(server.handle("ok-1")).toBeDefined();
    expect(server.handle("ok-2")).toBeUndefined();
    expect(await server.noticeHolds()).toBe(0);
    expect(r.requests).toHaveLength(0);
    h.advance(BOOT_STAGGER_MS);
    await h.settle();
    expect(server.handle("ok-2")).toBeDefined();

    expect(await server.noticeHolds()).toBe(5 + 1);
    // One message per keeper, each listing every held worker in its rooms.
    expect(r.requests.map((request) => request.address).sort()).toEqual(["alpha", "beta"]);
    const alpha = r.requests.find((request) => request.address === "alpha")!.text;
    for (const id of ["a-auth", "a-fresh", "b-crash", "b-gone"]) expect(alpha).toContain(`- ${id} in `);
    expect(alpha).not.toContain("c-boot");
    expect(alpha).toContain("The server restarted with 4 held workers in your rooms.");
    expect(alpha).toContain("    sign in to claude with your subscription (claude, then /login)");
    expect(alpha).toContain("    tt server restart a-fresh --fresh");
    expect(alpha).toContain(`- b-gone in ${b} · held: auth_required · folder missing · stale`);
    expect(alpha).toContain("    restore the folder, then sign in to claude with your subscription (claude, then /login)");
    expect(alpha).toContain("    or remove it: tt server stop b-crash, then tt server remove b-crash");
    // The summary covers several rooms, so its header names none of them.
    expect(alpha.split("\n")[0]).toMatch(/^\[talking-stick\] held workers across your rooms · server summary · ack: tt ack \S+$/);
    // A keeper with one new hold gets that hold's ordinary notice, no summary wrapper.
    const beta = r.requests.find((request) => request.address === "beta")!.text;
    expect(beta).toContain(`[talking-stick] room ${c} · ack: tt ack `);
    expect(beta).toContain("Server worker c-boot is held (bootstrap_failed, never started)");
    expect(beta).not.toContain("The server restarted with");
    // Each room keeps only its own workers' lines: nothing names another room or its workers.
    const own: Record<string, [string, string[]]> = { [roomA]: [a, ["a-auth", "a-fresh"]], [roomB]: [b, ["b-crash", "b-gone"]],
      [roomC]: [c, ["c-boot"]], [roomD]: [d, ["d-nokeeper"]] };
    const everyone = Object.values(own).flatMap(([, ids]) => ids);
    for (const [roomId, [dir, ids]] of Object.entries(own)) {
      const bodies = r.events(roomId).map((event) => JSON.parse(event.payload_json).body as string);
      expect(bodies).toHaveLength(ids.length);
      for (const id of ids) expect(bodies.some((body) => body.startsWith(`Server worker ${id} is held`))).toBe(true);
      for (const body of bodies) {
        for (const other of everyone.filter((id) => !ids.includes(id))) expect(body).not.toContain(other);
        for (const [otherDir] of Object.values(own).filter(([path]) => path !== dir && !path.startsWith(`${dir}/`))) {
          expect(body).not.toContain(`${otherDir} `);
        }
      }
    }
    expect(r.service.db.prepare("SELECT COUNT(*) AS n FROM room_events WHERE payload_json LIKE '%The server restarted%'").get())
      .toEqual({ n: 0 });
    expect(r.service.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM keeper_worker_notices WHERE digest_seq IS NOT NULL").get()!.n).toBe(5);

    // Later ticks send nothing again.
    for (let index = 0; index < 3; index++) {
      await server.tick();
      expect(await server.noticeHolds()).toBe(0);
    }
    expect(r.requests).toHaveLength(2);

    // A hold that happens after boot keeps the per-worker notice.
    r.held("a-late", a, "crash_loop");
    expect(await server.noticeHolds()).toBe(1);
    expect(r.requests).toHaveLength(3);
    expect(r.requests[2]).toMatchObject({ address: "alpha" });
    expect(r.requests[2].text).toContain("Server worker a-late is held (crash_loop, never started)");
  });

  test("a keeper with one held worker at boot gets one worker_held event and one ordinary delivery", async () => {
    const h = createRestartHarness();
    const r = withRooms(h);
    const a = r.folder("a");
    const roomA = r.room(a);
    r.keeper("alpha", [roomA]);
    r.held("w1", a, "crash_loop");
    const server = h.boot({ bridge: r.bridge, bootDigest: true });
    await server.tick();
    expect(await server.noticeHolds()).toBe(1);
    const events = r.events(roomA);
    expect(events).toHaveLength(1);
    expect(r.service.db.prepare("SELECT event_seq, digest_body, status FROM keeper_deliveries").all())
      .toEqual([{ event_seq: events[0].event_seq, digest_body: null, status: "queued" }]);
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0].text).toContain(`#${events[0].event_seq} worker_held server`);
  });

  test("a hold announced before a restart is in that startup's one summary, without touching its old delivery", async () => {
    const h = createRestartHarness();
    const r = withRooms(h);
    const [a, b] = ["a", "b"].map(r.folder);
    const [roomA, roomB] = [a, b].map(r.room);
    r.keeper("alpha", [roomA, roomB]);
    r.held("w-old", a, "auth_required");
    // Announced one by one while the first server runs; the keeper acknowledged it.
    let server = h.boot({ bridge: r.bridge });
    expect(await server.noticeHolds()).toBe(1);
    r.service.db.prepare("UPDATE keeper_deliveries SET acknowledged_at = 'acked'").run();
    const oldRow = () => r.service.db.prepare("SELECT * FROM keeper_deliveries WHERE event_seq > 0").all();
    const before = oldRow();
    expect(before).toHaveLength(1);
    expect(r.requests).toHaveLength(1);

    const summaries = () => r.service.db.prepare<[], { event_seq: number; digest_boot: string; room_id: string }>(
      "SELECT event_seq, digest_boot, room_id FROM keeper_deliveries WHERE digest_body IS NOT NULL ORDER BY event_seq DESC").all();
    for (const boot of [1, 2]) {
      await h.shutdown();
      server = h.boot({ bridge: r.bridge, bootDigest: true });
      await server.tick();
      // The first restart also brings a new hold in another room.
      if (boot === 1) r.held("w-new", b, "crash_loop");
      expect(await server.noticeHolds()).toBe(2);
      expect(r.requests).toHaveLength(1 + boot);
      const text = r.requests.at(-1)!.text;
      expect(text).toContain("- w-old in ");
      expect(text).toContain("- w-new in ");
      // A second pass and a retry within the same startup add nothing.
      await server.tick();
      expect(await server.noticeHolds()).toBe(0);
      expect(r.bridge.noticeHoldDigest!([], "unused")).toBe(0);
      expect(r.requests).toHaveLength(1 + boot);
      expect(summaries()).toHaveLength(boot);
      // The summary's key is its own, never a room event's, and the old row is untouched.
      expect(summaries()[0].event_seq).toBeLessThan(0);
      expect(oldRow()).toEqual(before);
    }
    const [second, first] = summaries();
    expect(second.digest_boot).not.toBe(first.digest_boot);
    // Each room has only its own worker's line: w-old once, w-new once (it was new only after the first restart).
    expect(r.events(roomA)).toHaveLength(1);
    expect(r.events(roomB)).toHaveLength(1);
    expect(r.service.db.prepare("SELECT COUNT(*) AS n FROM keeper_deliveries WHERE event_seq > 0").get()).toEqual({ n: 1 });
  });

  test("a summary too large for one envelope lists whole entries under 16 KiB, counts the rest, and is delivered once", async () => {
    const h = createRestartHarness();
    const r = withRooms(h);
    const [a, b] = ["räum-ä€", "zimmer-漢字"].map(r.folder);
    const [roomA, roomB] = [a, b].map(r.room);
    r.keeper("alpha", [roomA, roomB]);
    const total = 160;
    for (let index = 0; index < total; index++) {
      r.held(`wörker-€-${String(index).padStart(3, "0")}`, index % 2 ? b : a, index % 3 ? "auth_required" : "resume_failed");
    }
    const server = h.boot({ bridge: r.bridge, bootDigest: true });
    await server.tick();
    expect(await server.noticeHolds()).toBe(total);
    const [row] = r.service.db.prepare<[], { digest_body: string; status: string }>(
      "SELECT digest_body, status FROM keeper_deliveries").all();
    expect(row.status).toBe("queued");
    expect(Buffer.byteLength(row.digest_body, "utf8")).toBeLessThanOrEqual(16 * 1024);
    const listed = row.digest_body.split("\n").filter((line) => line.startsWith("- ")).length;
    expect(listed).toBeGreaterThan(10);
    expect(listed).toBeLessThan(total);
    const lines = row.digest_body.split("\n");
    expect(lines.at(-1)).toBe(`... and ${total - listed} more held workers. Run tt server status for the full list.`);
    // No entry is cut: every listed worker is followed by both of its choices.
    for (const [index, line] of lines.entries()) {
      if (line.startsWith("- ")) expect(lines[index + 2]).toMatch(/^ {4}or remove it: /);
    }
    expect(r.requests).toHaveLength(1);
    expect(Buffer.byteLength(r.requests[0].text, "utf8")).toBeLessThanOrEqual(24 * 1024);
    expect(r.requests[0].text).toContain("more held workers. Run tt server status for the full list.");
    // Every worker still has its own line in its own room.
    expect(r.events(roomA).length + r.events(roomB).length).toBe(total);
    await server.tick();
    expect(await server.noticeHolds()).toBe(0);
    expect(r.requests).toHaveLength(1);
  });

  test.each(["anchor", "other"] as const)(
    "deleting the %s room a summary covers voids it; the other room's new hold reaches its keeper once, with no second room line",
    async (which) => {
      const h = createRestartHarness();
      const r = withRooms(h);
      const [a, b] = ["a", "b"].map(r.folder);
      const [roomA, roomB] = [a, b].map(r.room);
      r.keeper("alpha", [roomA, roomB]);
      r.held("a1", a, "crash_loop");
      r.held("b1", b, "crash_loop");
      r.setKeeperLiveness("gone");
      const server = h.boot({ bridge: r.bridge, bootDigest: true });
      await server.tick();
      expect(await server.noticeHolds()).toBe(2);
      expect(r.service.db.prepare("SELECT COUNT(*) AS n FROM keeper_digest_rooms").get()).toEqual({ n: 2 });
      const [gone, kept, keptDir, keptWorker, goneWorker, goneDir] = which === "anchor"
        ? [roomA, roomB, b, "b1", "a1", a] : [roomB, roomA, a, "a1", "b1", b];
      (r.service as unknown as { deleteRoom(id: string): void }).deleteRoom(gone);
      // No coverage row names the deleted room, or speaks for the voided summary at all.
      expect(r.service.db.prepare("SELECT COUNT(*) AS n FROM keeper_digest_rooms").get()).toEqual({ n: 0 });
      r.setKeeperLiveness("alive");
      h.advance(6 * 60_000);
      for (let index = 0; index < 2; index++) {
        await server.tick();
        expect(await server.noticeHolds()).toBe(0);
      }
      expect(r.requests).toHaveLength(1);
      expect(r.requests[0].text).toContain(`Server worker ${keptWorker} is held (crash_loop, never started) in ${keptDir}`);
      expect(r.requests[0].text).not.toContain(`Server worker ${goneWorker} is held`);
      expect(r.requests[0].text).not.toContain(`${goneDir}.`);
      expect(r.events(kept)).toHaveLength(1);
    });

  test("unregistering a keeper deletes its unsent summary and its coverage; no hold is announced again in a room", async () => {
    const h = createRestartHarness();
    const r = withRooms(h);
    const [a, b] = ["a", "b"].map(r.folder);
    const [roomA, roomB] = [a, b].map(r.room);
    r.keeper("alpha", [roomA, roomB]);
    r.held("a1", a, "crash_loop");
    r.held("b1", b, "crash_loop");
    r.setKeeperLiveness("gone");
    const server = h.boot({ bridge: r.bridge, bootDigest: true });
    await server.tick();
    expect(await server.noticeHolds()).toBe(2);
    expect(r.service.unregisterKeeper({ alias: "alpha", agent_id: OP })).toBe(true);
    expect(r.service.db.prepare("SELECT COUNT(*) AS n FROM keeper_deliveries").get()).toEqual({ n: 0 });
    expect(r.service.db.prepare("SELECT COUNT(*) AS n FROM keeper_digest_rooms").get()).toEqual({ n: 0 });
    expect(await server.noticeHolds()).toBe(0);
    expect(r.events(roomA)).toHaveLength(1);
    expect(r.events(roomB)).toHaveLength(1);
    expect(r.requests).toHaveLength(0);
  });

  test("a digest for an unreachable keeper is recorded unsent, retried later once, and never replayed", async () => {
    const h = createRestartHarness();
    const r = withRooms(h);
    const a = r.folder("a");
    const roomA = r.room(a);
    r.keeper("alpha", [roomA]);
    r.held("w1", a, "auth_required");
    r.held("w2", a, "crash_loop");
    r.setKeeperLiveness("gone");
    const server = h.boot({ bridge: r.bridge, bootDigest: true });
    await server.tick();
    expect(await server.noticeHolds()).toBe(2);
    expect(r.requests).toHaveLength(0);
    expect(r.service.db.prepare("SELECT status, error FROM keeper_deliveries").all())
      .toEqual([{ status: "failed", error: "keeper_process_unverified" }]);

    r.setKeeperLiveness("alive");
    h.advance(6 * 60_000);
    expect(await server.noticeHolds()).toBe(0);
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0].text).toContain("- w1 in ");
    expect(r.requests[0].text).toContain("- w2 in ");
    h.advance(60 * 60_000);
    await server.tick();
    expect(await server.noticeHolds()).toBe(0);
    expect(r.requests).toHaveLength(1);
  });

  test("keeper restart digest omits stop/remove for pin_unavailable holds, keeps model details off room notices, and preserves unrelated remedies", async () => {
    const h = createRestartHarness();
    const r = withRooms(h);
    const a = r.folder("a");
    const roomA = r.room(a);
    r.keeper("alpha", [roomA]);

    // 1. Marked pin_unavailable hold on a worker with a configured model, even across repeated boots.
    h.store.addWorker({
      worker_id: "w-pin", harness: "grok", cwd: a, model: "grok-4.6",
      permissions: { harness: "grok", mode: "default" }, env: []
    }, OP, "t");
    h.store.recordGeneration({
      worker_id: "w-pin", generation: 1, pid: 101, process_started_at: "s1", pgid: 101,
      session_id: null, state: "dead", started_at: "t"
    });
    h.store.endGeneration("w-pin", 1, "t", {
      error: 'Configured model "grok-4.6" is unavailable.',
      rpc: { method: "session/set_model", phase: "unsent", pin_unavailable: true }
    });
    h.store.hold("w-pin", "protocol_error", "t");
    h.store.db.prepare("UPDATE workers SET hold_boot_count = 3 WHERE worker_id = ?").run("w-pin");

    // 2. Unrelated generic protocol_error hold (no pin_unavailable marker) and crash_loop hold in the same digest.
    h.store.addWorker({
      worker_id: "w-proto", harness: "grok", cwd: a,
      permissions: { harness: "grok", mode: "default" }, env: []
    }, OP, "t");
    h.store.recordGeneration({
      worker_id: "w-proto", generation: 1, pid: 102, process_started_at: "s2", pgid: 102,
      session_id: null, state: "dead", started_at: "t"
    });
    h.store.endGeneration("w-proto", 1, "t", {
      error: "bad frame",
      rpc: { method: "session/set_model", phase: "rejected", code: -32602 }
    });
    h.store.hold("w-proto", "protocol_error", "t");
    r.held("w-crash", a, "crash_loop");

    const server = h.boot({ bridge: r.bridge, bootDigest: true });
    await server.tick();
    expect(await server.noticeHolds()).toBe(3);

    const digest = r.requests.find((request) => request.address === "alpha")!.text;
    expect(digest).toContain("The server restarted with 3 held workers in your rooms.");

    // Pin hold block points only to tt server status, with zero stop/remove and zero configured model ID.
    const pinIdx = digest.indexOf("- w-pin in ");
    const protoIdx = digest.indexOf("- w-proto in ");
    const crashIdx = digest.indexOf("- w-crash in ");
    expect(pinIdx).toBeGreaterThanOrEqual(0);
    expect(protoIdx).toBeGreaterThanOrEqual(0);
    expect(crashIdx).toBeGreaterThanOrEqual(0);
    const ordered = [pinIdx, protoIdx, crashIdx].sort((x, y) => x - y);
    const nextAfterPin = ordered.find((idx) => idx > pinIdx) ?? digest.length;
    const pinBlock = digest.slice(pinIdx, nextAfterPin);
    const expectedPinRemedy = "check tt server status for the configured model; restore its availability before tt server resume w-pin; " +
      "if permanently unavailable, leave w-pin held and start a separate worker";
    expect(pinBlock).toContain(`- w-pin in ${a} · held: configured model unavailable · stale: held across 4 restarts`);
    expect(pinBlock).toContain(`    ${expectedPinRemedy}`);
    expect(pinBlock.indexOf("tt server status")).toBeLessThan(pinBlock.indexOf("tt server resume w-pin"));
    expect(pinBlock.indexOf("tt server resume w-pin")).toBeLessThan(pinBlock.indexOf("leave w-pin held and start a separate worker"));
    expect(pinBlock).not.toContain("grok-4.6");
    expect(pinBlock).not.toContain("session/set_model");
    expect(pinBlock).not.toMatch(/or remove it|tt server stop|tt server remove/i);

    // Unrelated generic protocol_error and crash_loop holds preserve their exact remedies including remove.
    expect(digest).toContain(`- w-proto in ${a} · held: protocol_error`);
    expect(digest).toContain("    or remove it: tt server stop w-proto, then tt server remove w-proto");
    expect(digest).toContain(`- w-crash in ${a} · held: crash_loop`);
    expect(digest).toContain("    or remove it: tt server stop w-crash, then tt server remove w-crash");

    // Room-wide worker_held event for w-pin shares the exact remedy order and omits the model ID and stop/remove too.
    const bodies = r.events(roomA).map((event) => JSON.parse(event.payload_json).body as string);
    const pinRoomNotice = bodies.find((body) => body.includes("w-pin"))!;
    expect(pinRoomNotice).toBe(`Server worker w-pin is held (configured model unavailable, generation 1) in ${a}. Next: ${expectedPinRemedy}.`);
    expect(pinRoomNotice).not.toContain("grok-4.6");
    expect(pinRoomNotice).not.toContain("session/set_model");

    // Direct helper coverage: pin_unavailable with folder_missing keeps restore-folder first and omits removal; non-protocol_error ignores marker.
    const folderMissingChoices = heldWorkerChoices({
      worker_id: "w-pin", hold_reason: "protocol_error", folder_missing: true, desired: "running", harness: "grok",
      rpc: { method: "session/set_model", phase: "unsent", pin_unavailable: true }
    });
    expect(folderMissingChoices).toEqual([`restore the folder, then ${expectedPinRemedy}`]);
    expect(folderMissingChoices[0].indexOf("restore the folder")).toBeLessThan(folderMissingChoices[0].indexOf("tt server status"));

    expect(heldWorkerDigestText([{
      worker_id: "w-other", generation: 1, hold_reason: "crash_loop", cwd: a, harness: "grok",
      rpc: { method: "session/set_model", phase: "unsent", pin_unavailable: true },
      folder_missing: false, hold_boot_count: 2, desired: "running", room_path: a, room_open: true
    }])).toContain("or remove it: tt server stop w-other, then tt server remove w-other");

    // Byte-cap truncation preserves whole pin_unavailable entries under maxBytes and omits remove.
    const capped = heldWorkerDigestText([
      {
        worker_id: "w-pin-1", generation: 1, hold_reason: "protocol_error", cwd: "/rooms/alpha", harness: "grok",
        rpc: { method: "session/set_model", phase: "unsent", pin_unavailable: true },
        folder_missing: false, hold_boot_count: 3, desired: "running", room_path: "/rooms/alpha", room_open: true
      },
      {
        worker_id: "w-pin-2", generation: 1, hold_reason: "protocol_error", cwd: "/rooms/alpha", harness: "grok",
        rpc: { method: "session/set_model", phase: "unsent", pin_unavailable: true },
        folder_missing: false, hold_boot_count: 3, desired: "running", room_path: "/rooms/alpha", room_open: true
      },
      {
        worker_id: "w-other-3", generation: 1, hold_reason: "crash_loop", cwd: "/rooms/alpha", harness: "grok",
        folder_missing: false, hold_boot_count: 0, desired: "running", room_path: "/rooms/alpha", room_open: true
      }
    ], 520);
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(520);
    expect(capped).toContain("- w-pin-1 in /rooms/alpha");
    expect(capped).toContain("tt server resume w-pin-1");
    expect(capped).toContain("... and 2 more held workers. Run tt server status for the full list.");
    expect(capped).not.toMatch(/or remove it|tt server stop|tt server remove/i);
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
  expect(current()).toEqual({ phase: "tool", started_at: started, tool_started_at: new Date(Date.parse(started) + 2000).toISOString(),
    last_event_at: h.now().toISOString() });
  emit("tool_output", "content-marker-two");
  h.advance(9_000);
  const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: readServerWorkers(h.store.db) }, {
    membersForSession: () => [], memberAlive: () => false,
    roomForPath: (room_path) => ({ room_path, room_id: null })
  });
  expect(headlessWhoLines(view.workers, String, h.now())[0]).toContain("tool 15s · turn 17s · last event 9s ago");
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

test("G11 S4a refreshes last_model_activity_at on pre-turn metadata and native approval_resolved while keeping unscoped refusals audit-only", async () => {
  const h = createRestartHarness();
  const id = "w-activity";
  h.addWorker(id, "codex");
  const server = h.boot({ stateDir: h.root });
  await h.settle();
  const handle = h.adapters.codex.handles.get(id)!;
  const log = workerTurnLogPath(h.root, id);
  const current = () => readServerWorkers(h.store.db, h.now().getTime())[0].generation?.turn;

  let releaseAnswer!: () => void;
  handle.answerApproval = () => new Promise<void>(resolve => { releaseAnswer = resolve; });

  const t0 = h.now().toISOString();
  await server.submit(id, "hello", "start_turn", "operator");
  expect(current()).toEqual({ phase: "model", started_at: t0, last_event_at: t0 });

  // Before turn_started binds a native turn id, session_update advances activity without logging.
  h.advance(10_000);
  const t1 = h.now().toISOString();
  handle.emit({ type: "activity", native_turn_id: "pending-id", kind: "session_update" });
  expect(current()).toEqual({ phase: "model", started_at: t0, last_event_at: t1 });
  expect(readTurnLog(log)?.events.map(e => e.kind)).toEqual(["turn_started"]);

  // Non-session_update activity cannot sneak in before turn_started.
  h.advance(5_000);
  handle.emit({ type: "activity", native_turn_id: "pending-id", kind: "text", detail: { text: "ignored" } });
  expect(current()?.last_event_at).toBe(t1);

  const t2 = h.now().toISOString();
  handle.emit({ type: "turn_started", native_turn_id: "turn-1" });
  expect(current()).toEqual({ phase: "model", started_at: t0, last_event_at: t2 });

  // Native approval_resolved clears the permission phase, updates activity time, and logs once even if answerApproval settles later.
  h.advance(5_000);
  handle.emit({ type: "approval_requested", native_request_id: "req-1", tool: "shell", summary: "run ls", detail: "{}" });
  expect(current()?.phase).toBe("permission");

  h.advance(7_000);
  const t3 = h.now().toISOString();
  handle.emit({ type: "approval_resolved", native_request_id: "req-1" });
  expect(current()).toEqual({ phase: "model", started_at: t0, last_event_at: t3 });

  h.advance(3_000);
  releaseAnswer();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(readTurnLog(log)?.events.filter(e => e.kind === "permission_resolved")).toHaveLength(1);

  // Unscoped refusal audits (e.g. foreign-thread or late refusals) keep auditing without masking a stalled turn.
  h.advance(4_000);
  handle.emit({ type: "approval_refused", native_request_id: "req-2", tool: "shell", summary: "run rm", detail: "{}" });
  expect(current()?.last_event_at).toBe(t3);

  h.advance(6_000);
  handle.emit({ type: "request_refused", method: "fs/readTextFile" });
  expect(current()?.last_event_at).toBe(t3);
  expect(h.store.auditRows(id).some(row => row.action === "native_request_refused")).toBe(true);
});
