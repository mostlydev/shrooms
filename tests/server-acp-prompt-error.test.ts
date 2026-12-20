import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickCommands, TalkingStickService } from "../src/index.js";
import { createHeadlessLookups, headlessWhoLines, routeHeadlessWorkers } from "../src/cli/chat-server.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleServerCommand } from "../src/cli/server-commands.js";
import { prepareServerRoot } from "../src/server/root.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { PortalStream, type PortalStreamEnvelope } from "../src/portal/stream.js";
import type { PortalDataSection } from "../src/portal/theme.js";
import type { WorkerEvent, WorkerSpec } from "../src/server/adapter.js";
import { AcpRpc, classifyPromptRejection } from "../src/server/adapters/acp-rpc.js";
import { AcpWorkerHandle } from "../src/server/adapters/acp-worker.js";
import type { ManagedProcess } from "../src/server/adapters/process.js";
import { Server } from "../src/server/daemon.js";
import { formatTurnErrorLabel, holdAction, holdRemedy } from "../src/server/hold-remedy.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, parseTurnErrorInfo, parseTurnOutcome, serverDatabasePath } from "../src/server/state.js";
import { requestWorkerControl } from "../src/server/worker-control.js";
import { workerTurnLogPath } from "../src/server/turn-log.js";
import { openSqlite } from "../src/sqlite.js";
import { FakeAdapter, type FakeHandle } from "./fixtures/server-fake.js";

const HOST = "host-acp-err";
const OP = "human:op";
const AT = "2026-12-15T14:00:00.000Z";
const CANARY = "CANARY_SECRET_XYZ_999";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function settle(ms = 40): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeManagedProcess(onWrite: (line: string) => void): ManagedProcess {
  let isAlive = true;
  return {
    pid: 9901,
    pgid: 9901,
    processStartedAt: "2026-12-15T14:00:00Z",
    alive: () => isAlive,
    write: async (line: string) => {
      if (!isAlive) throw new Error("closed");
      onWrite(line);
    },
    stop: async () => { isAlive = false; }
  };
}

describe("ACP session/prompt rejection classification and sanitization", () => {
  test("classifies ACP v1 -32000 auth precedence and allowlisted structured exhaustion separately from 429 rate-limit, generic -32603, and echoed prompts", () => {
    // ACP v1 defines -32000 as auth_required: strict precedence over quota/rate-limit tokens!
    expect(classifyPromptRejection({ code: -32000, message: "Auth required" }, -32000))
      .toEqual({ kind: "auth_required", auth: true });
    expect(classifyPromptRejection({ code: -32000, data: { reason: "insufficient_quota" } }, -32000))
      .toEqual({ kind: "auth_required", auth: true });
    expect(classifyPromptRejection({ code: 401, message: "Unauthorized" }, 401))
      .toEqual({ kind: "auth_required", auth: true });
    expect(classifyPromptRejection({ code: -32603, data: { reason: "unauthenticated" } }, -32603))
      .toEqual({ kind: "auth_required", auth: true });

    // Allowlisted structured exhaustion reasons (on non-auth codes like -32603) -> provider_exhausted
    expect(classifyPromptRejection({ code: -32603, message: CANARY, data: { reason: "insufficient_quota" } }, -32603))
      .toEqual({ kind: "provider_exhausted", auth: false });
    expect(classifyPromptRejection({ code: -32603, data: { details: [{ reason: "QUOTA_EXCEEDED" }] } }, -32603))
      .toEqual({ kind: "provider_exhausted", auth: false });
    expect(classifyPromptRejection({ code: -32603, data: { error: { code: "usage_limit_exceeded" } } }, -32603))
      .toEqual({ kind: "provider_exhausted", auth: false });

    // Bare 429 or structured rate-limit -> rate_limited (NEVER provider_exhausted!)
    expect(classifyPromptRejection({ code: 429, message: "Too many requests" }, 429))
      .toEqual({ kind: "rate_limited", auth: false });
    expect(classifyPromptRejection({ code: -32603, data: { http_status: 429 } }, -32603))
      .toEqual({ kind: "rate_limited", auth: false });
    expect(classifyPromptRejection({ code: -32603, data: { reason: "rate_limit_exceeded" } }, -32603))
      .toEqual({ kind: "rate_limited", auth: false });

    // Generic -32603, exact single-token message-only strings (R04), fuzzy message/reason substrings (R06), and echoed prompts NEVER establish auth or exhaustion!
    expect(classifyPromptRejection({
      code: -32603,
      message: `Echoed prompt: why did 401 login required insufficient_quota quota_exceeded ${CANARY} happen?`
    }, -32603)).toEqual({ kind: "rejected", auth: false });
    expect(classifyPromptRejection({ code: -32603, message: "insufficient_quota" }, -32603))
      .toEqual({ kind: "rejected", auth: false });
    expect(classifyPromptRejection({ code: -32603, message: "Your quota has been exceeded" }, -32603))
      .toEqual({ kind: "rejected", auth: false });
    expect(classifyPromptRejection({ code: -32603, data: { reason: "not_insufficient_quota" } }, -32603))
      .toEqual({ kind: "rejected", auth: false });
    expect(classifyPromptRejection({ code: -32603, data: { reason: "insufficient_quota_extra" } }, -32603))
      .toEqual({ kind: "rejected", auth: false });

    // H03: label formatting covers all four kinds cleanly with and without numeric codes.
    expect(formatTurnErrorLabel({ kind: "provider_exhausted", code: -32603 })).toBe("provider exhausted (code -32603)");
    expect(formatTurnErrorLabel({ kind: "provider_exhausted", code: null })).toBe("provider exhausted");
    expect(formatTurnErrorLabel({ kind: "rate_limited", code: 429 })).toBe("rate limited (code 429)");
    expect(formatTurnErrorLabel({ kind: "auth_required", code: -32000 })).toBe("authentication required (code -32000)");
    expect(formatTurnErrorLabel({ kind: "rejected", code: -32603 })).toBe("request rejected (code -32603)");
  });

  test("AcpWorkerHandle carries sanitized TurnErrorInfo on turn_completed for pre-start and post-start rejections without leaking secrets", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let handle!: AcpWorkerHandle;
    const proc = makeFakeManagedProcess((line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      sent.push(msg);
      if (msg.method === "initialize") {
        queueMicrotask(() => handle.receive(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })));
      } else if (msg.method === "session/new") {
        queueMicrotask(() => handle.receive(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } })));
      }
    });
    handle = new AcpWorkerHandle(1, { name: "Grok", resumeEchoesSession: false, journalPermissions: false, requestTimeoutMs: 500 });
    handle.attach(proc);
    const events: WorkerEvent[] = [];
    handle.onEvent((e) => events.push(e));
    await handle.initialize("/tmp", undefined, 500);

    // 1. Pre-start rejection with structured exhaustion + canary secret in message/data.
    const outcome1 = handle.submit({ input_id: "in-pre", mode: "start_turn", text: `Prompt ${CANARY}` });
    await until(() => sent.some((m) => m.method === "session/prompt"));
    const req1 = sent.find((m) => m.method === "session/prompt")!;
    handle.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: req1.id,
      error: { code: -32099, message: `Quota exhausted for ${CANARY}`, data: { reason: "insufficient_quota", raw: CANARY } }
    }));
    expect(await outcome1).toBe("written");
    await until(() => events.some((e) => e.type === "turn_completed" && e.native_turn_id === "in-pre"));
    const completed1 = events.find((e) => e.type === "turn_completed" && e.native_turn_id === "in-pre");
    expect(completed1).toEqual({
      type: "turn_completed",
      native_turn_id: "in-pre",
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32099 }
    });
    expect(events.some((e) => e.type === "turn_started" && e.native_turn_id === "in-pre")).toBe(false);
    expect(events).toContainEqual({ type: "input", input_id: "in-pre", outcome: "uncertain", native_turn_id: "in-pre" });
    expect(JSON.stringify(events)).not.toContain(CANARY);

    // 2. Post-start rejection with 429 rate-limit -> emits turn_started then turn_completed with rate_limited, no auth state.
    const outcome2 = handle.submit({ input_id: "in-post", mode: "start_turn", text: "Second prompt" });
    await until(() => sent.filter((m) => m.method === "session/prompt").length === 2);
    const req2 = sent.filter((m) => m.method === "session/prompt")[1]!;
    handle.receive(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { text: "thinking" } } }
    }));
    handle.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: req2.id,
      error: { code: 429, message: `Rate limited ${CANARY}` }
    }));
    expect(await outcome2).toBe("written");
    await until(() => events.some((e) => e.type === "turn_completed" && e.native_turn_id === "in-post"));
    expect(events.some((e) => e.type === "turn_started" && e.native_turn_id === "in-post")).toBe(true);
    const completed2 = events.find((e) => e.type === "turn_completed" && e.native_turn_id === "in-post");
    expect(completed2).toEqual({
      type: "turn_completed",
      native_turn_id: "in-post",
      outcome: "error",
      error: { kind: "rate_limited", method: "session/prompt", phase: "rejected", code: 429 }
    });
    expect(events.some((e) => e.type === "state" && e.state === "auth_required")).toBe(false);

    // 3. ACP v1 -32000 auth rejection emits auth_required state BEFORE turn_completed so idle/drain cannot race ahead.
    const outcome3 = handle.submit({ input_id: "in-auth", mode: "start_turn", text: "Third prompt" });
    await until(() => sent.filter((m) => m.method === "session/prompt").length === 3);
    const req3 = sent.filter((m) => m.method === "session/prompt")[2]!;
    handle.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: req3.id,
      error: { code: -32000, message: "Login required" }
    }));
    expect(await outcome3).toBe("written");
    await until(() => events.some((e) => e.type === "turn_completed" && e.native_turn_id === "in-auth"));
    const authStateIdx = events.findIndex((e) => e.type === "state" && e.state === "auth_required");
    const authCompIdx = events.findIndex((e) => e.type === "turn_completed" && e.native_turn_id === "in-auth");
    expect(authStateIdx).toBeGreaterThanOrEqual(0);
    expect(authCompIdx).toBeGreaterThan(authStateIdx);
    expect(events[authCompIdx]).toEqual({
      type: "turn_completed",
      native_turn_id: "in-auth",
      outcome: "error",
      error: { kind: "auth_required", method: "session/prompt", phase: "rejected", code: -32000 }
    });

    // 4. Non-end_turn stopReason and cancellation remain distinct (no error object attached).
    const outcome4 = handle.submit({ input_id: "in-cancel", mode: "start_turn", text: "Fourth" });
    await until(() => sent.filter((m) => m.method === "session/prompt").length === 4);
    const req4 = sent.filter((m) => m.method === "session/prompt")[3]!;
    handle.receive(JSON.stringify({ jsonrpc: "2.0", id: req4.id, result: { stopReason: "cancelled" } }));
    expect(await outcome4).toBe("written");
    await until(() => events.some((e) => e.type === "turn_completed" && e.native_turn_id === "in-cancel"));
    expect(events).toContainEqual({ type: "turn_completed", native_turn_id: "in-cancel", outcome: "interrupted" });

    const outcome5 = handle.submit({ input_id: "in-max", mode: "start_turn", text: "Fifth" });
    await until(() => sent.filter((m) => m.method === "session/prompt").length === 5);
    const req5 = sent.filter((m) => m.method === "session/prompt")[4]!;
    handle.receive(JSON.stringify({ jsonrpc: "2.0", id: req5.id, result: { stopReason: "max_tokens" } }));
    expect(await outcome5).toBe("written");
    await until(() => events.some((e) => e.type === "turn_completed" && e.native_turn_id === "in-max"));
    expect(events).toContainEqual({ type: "turn_completed", native_turn_id: "in-max", outcome: "error" });
  });

  test("AcpRpc rejects non-safe-integer error codes cleanly to null/undefined and preserves legacy auth detection on non-prompt methods (R08)", async () => {
    const rpc = new AcpRpc();
    rpc.process = makeFakeManagedProcess((line) => {
      const msg = JSON.parse(line) as { id: number; method: string };
      if (msg.method === "session/new") {
        queueMicrotask(() => rpc.complete({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "User is not logged in" }
        }));
        return;
      }
      if (msg.method === "session/prompt" && msg.id === 2) {
        queueMicrotask(() => rpc.complete({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "User is not logged in" }
        }));
        return;
      }
      queueMicrotask(() => rpc.complete({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: 1.5, data: { reason: "insufficient_quota" } }
      }));
    });
    // Non-prompt method keeps legacy message auth detection (auth=true).
    await expect(rpc.request("session/new", {}, 500)).rejects.toMatchObject({
      phase: "rejected",
      auth: true,
      method: "session/new"
    });
    // session/prompt with identical message-only error stays generic rejected (auth=false).
    await expect(rpc.request("session/prompt", {}, 500)).rejects.toMatchObject({
      phase: "rejected",
      auth: false,
      errorKind: "rejected"
    });
    // Non-safe-integer code normalizes to undefined while preserving structured exhaustion.
    await expect(rpc.request("session/prompt", {}, 500)).rejects.toMatchObject({
      phase: "rejected",
      code: undefined,
      errorKind: "provider_exhausted"
    });
  });
});

describe("Daemon, persistence, CLI/chat/portal, and reconnect behavior for ACP prompt errors", () => {
  async function makeEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-acp-err-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, "data");
    const stateBase = path.join(root, "state-base");
    const stateDir = prepareServerRoot(dataDir, { ...process.env, SHROOMS_SERVER_STATE_DIR: stateBase }).dir;
    const roomDir = path.join(root, "room");
    fs.mkdirSync(roomDir, { recursive: true });
    let clock = new Date(AT);
    const service = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: () => clock,
      processLivenessChecker: () => "alive"
    });
    cleanup.push(() => service.close());
    const commands = new TalkingStickCommands(service);
    const store = new ServerStore(serverDatabasePath(stateDir));
    cleanup.push(() => store.close());
    const adapter = new FakeAdapter("grok");
    const socketPath = path.join(root, "intake.sock");
    const bridge = createRoomBridge(service, { dataDir, hostId: HOST });
    const server = new Server({
      store,
      stateDir,
      adapters: { grok: adapter },
      processLiveness: () => "alive",
      now: () => clock,
      bridge,
      socketPath
    });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    const spec: WorkerSpec = {
      worker_id: "w-grok",
      harness: "grok",
      cwd: roomDir,
      permissions: { harness: "grok" },
      env: []
    };
    store.addWorker(spec, OP, AT);
    const started = new Promise<FakeHandle>((resolve) => {
      const orig = adapter.start.bind(adapter);
      adapter.start = async (...args) => {
        const h = await orig(...args) as FakeHandle;
        resolve(h);
        return h;
      };
    });
    await server.tick();
    const handle = await started;
    // Join the room and register its server wake endpoint so real fence() + native_delivery_batches run!
    const meta = {
      host_id: HOST, pid: handle.pid, process_started_at: handle.processStartedAt,
      session_kind: "harness_cli" as const, display_name: "grok", harness_name: "grok",
      harness_host_id: HOST, harness_pid: handle.pid, harness_process_started_at: handle.processStartedAt,
      harness_session_id: "harness:sess-grok-1"
    };
    const joined = service.joinPath({
      agent_id: "grok:w1",
      context_path: roomDir,
      process_metadata: meta
    });
    service.joinPath({ agent_id: OP, context_path: roomDir });
    commands.registerNativeWakeEndpoints(
      { agent_id: "grok:w1", process_metadata: meta },
      { room_id: joined.room_id, env: handle.spec.server_env ?? {}, host_id: HOST }
    );
    handle.emit({ type: "session", session_id: "sess-grok-1" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => store.latestGeneration("w-grok")?.session_id === "sess-grok-1");
    await settle(20);
    // Grab the real per-generation delivery token created by the daemon!
    const deliveryToken = (server as unknown as { deliveryTokens: Map<string, { token: string }> }).deliveryTokens.get("w-grok")!.token;
    const seedBatch = (batchToken: string, body: string) => {
      const sent = service.sendMessage({
        agent_id: OP,
        room_id: joined.room_id,
        to_agent_id: "grok:w1",
        body
      });
      service.db.prepare(`INSERT OR IGNORE INTO native_event_receipts
        (room_id, agent_id, event_seq) VALUES (?, 'grok:w1', ?)`).run(joined.room_id, sent.event_seq);
      service.db.prepare(`INSERT INTO native_delivery_batches
        (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json)
        VALUES (?, ?, 'grok:w1', 'harness:sess-grok-1', ?, ?)`).run(batchToken, joined.room_id, HOST, JSON.stringify([sent.event_seq]));
      return sent.event_seq;
    };
    const captureServerStatus = async () => {
      const chunks: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      const prevData = process.env.TALKING_STICK_DATA_DIR;
      const prevState = process.env.SHROOMS_SERVER_STATE_DIR;
      process.env.TALKING_STICK_DATA_DIR = dataDir;
      process.env.SHROOMS_SERVER_STATE_DIR = stateBase;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
      try {
        await handleServerCommand(
          parseCommand(["server", "status", "--text"]),
          { liveness: () => "alive" }
        );
      } finally {
        process.stdout.write = origWrite;
        if (prevData === undefined) delete process.env.TALKING_STICK_DATA_DIR;
        else process.env.TALKING_STICK_DATA_DIR = prevData;
        if (prevState === undefined) delete process.env.SHROOMS_SERVER_STATE_DIR;
        else process.env.SHROOMS_SERVER_STATE_DIR = prevState;
      }
      return chunks.join("");
    };
    return {
      root, dataDir, stateDir, roomDir, roomId: joined.room_id, service, commands, store, adapter, server, handle, deliveryToken,
      seedBatch, captureServerStatus,
      advance: (ms: number) => { clock = new Date(clock.getTime() + ms); }
    };
  }

  test("provider_exhausted holds before idle/drain, preserves uncertain inputs and queued backlog, survives probes, and operator resume never replays uncertain input", async () => {
    const env = await makeEnv();
    const deliveryToken = env.deliveryToken;
    // Intercept room intakes: first returns written, emits uncertain + pre-start turn_completed(provider_exhausted).
    const submitted: string[] = [];
    let releaseFirst: (() => void) | null = null;
    env.handle.submit = async (input) => {
      submitted.push(input.input_id);
      if (submitted.length === 1) {
        releaseFirst = () => {
          env.handle.emit({ type: "input", input_id: input.input_id, outcome: "uncertain", native_turn_id: input.input_id });
          env.handle.emit({
            type: "turn_completed",
            native_turn_id: input.input_id,
            outcome: "error",
            error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
          });
        };
        return "written";
      }
      return "accepted";
    };

    // Enqueue two real room intakes backed by real native_delivery_batches: first dispatches, second queues behind it!
    env.seedBatch("batch-1", `First prompt ${CANARY}`);
    env.seedBatch("batch-2", "Second queued prompt");
    const ans1 = env.server.acceptIntake({
      type: "deliver", worker_id: "w-grok", generation: 1, token: deliveryToken,
      batch_token: "batch-1", text: `First prompt ${CANARY}`
    });
    expect(ans1.outcome).toBe("queued");
    const ans2 = env.server.acceptIntake({
      type: "deliver", worker_id: "w-grok", generation: 1, token: deliveryToken,
      batch_token: "batch-2", text: "Second queued prompt"
    });
    expect(ans2.outcome).toBe("queued");
    await until(() => releaseFirst !== null);
    // D03: gate handle.stop and spy on store.updateGeneration, drain, and applyLiveModelChange during releaseFirst()
    // so removing the break after provider_exhausted fails deterministically!
    let releaseStop!: () => void;
    const origStop = env.handle.stop.bind(env.handle);
    env.handle.stop = async () => {
      await new Promise<void>((resolve) => { releaseStop = resolve; });
      await origStop();
    };
    const stateWritesDuringCompletion: Array<string | undefined> = [];
    const origUpdateGen = env.store.updateGeneration.bind(env.store);
    env.store.updateGeneration = ((wId, gen, fields) => {
      stateWritesDuringCompletion.push(fields.state);
      return origUpdateGen(wId, gen, fields);
    }) as typeof env.store.updateGeneration;
    let drainCallsDuringCompletion = 0;
    let modelApplyCallsDuringCompletion = 0;
    const serverPriv = env.server as unknown as {
      drain(workerId: string): void;
      applyLiveModelChange(workerId: string, handle: unknown): Promise<void>;
    };
    const origDrain = serverPriv.drain.bind(env.server);
    const origApplyModel = serverPriv.applyLiveModelChange.bind(env.server);
    serverPriv.drain = (wId: string) => { drainCallsDuringCompletion += 1; origDrain(wId); };
    serverPriv.applyLiveModelChange = (wId: string, h: unknown) => {
      modelApplyCallsDuringCompletion += 1;
      return origApplyModel(wId, h);
    };

    releaseFirst!();

    // Synchronous completion window assertions (BEFORE stop finishes -> zero idle write, zero model apply, zero drain!).
    expect(env.store.worker("w-grok")?.hold_reason).toBe("provider_exhausted");
    expect(stateWritesDuringCompletion).not.toContain("idle");
    expect(drainCallsDuringCompletion).toBe(0);
    expect(modelApplyCallsDuringCompletion).toBe(0);
    expect(env.store.latestGeneration("w-grok")!.state).not.toBe("idle");

    env.store.updateGeneration = origUpdateGen;
    serverPriv.drain = origDrain;
    serverPriv.applyLiveModelChange = origApplyModel;
    releaseStop();
    await until(() => env.store.latestGeneration("w-grok")?.ended_at !== null);
    await settle(40);

    // 1. Only first intake was ever submitted; second was never sent (rejected at generation end, never dispatched)!
    expect(submitted).toHaveLength(1);
    const firstId = submitted[0]!;
    const in1 = env.store.db.prepare("SELECT state FROM inputs WHERE input_id = ?").get(firstId) as { state: string };
    const in2 = env.store.db.prepare("SELECT state FROM inputs WHERE batch_token = 'batch-2'").get() as { state: string };
    expect(in1.state).toBe("uncertain");
    expect(in2.state).toBe("rejected");
    // Room backlog (both delivery batches and unread receipts) and delivery token hash are preserved untouched!
    const openBatches = env.service.db.prepare(
      "SELECT token, acknowledged_at FROM native_delivery_batches WHERE token IN ('batch-1', 'batch-2') ORDER BY token"
    ).all() as Array<{ token: string; acknowledged_at: string | null }>;
    expect(openBatches).toEqual([
      { token: "batch-1", acknowledged_at: null },
      { token: "batch-2", acknowledged_at: null }
    ]);
    const unreadCount = (env.service.db.prepare(
      "SELECT COUNT(*) AS n FROM native_event_receipts WHERE room_id = ? AND agent_id = 'grok:w1' AND consumed_at IS NULL"
    ).get(env.roomId) as { n: number }).n;
    expect(unreadCount).toBe(2);
    expect(env.store.generation("w-grok", 1)!.delivery_token_hash).toBe(createHash("sha256").update(deliveryToken).digest("hex"));
    // Further intake while held is refused!
    const ans3 = env.server.acceptIntake({
      type: "deliver", worker_id: "w-grok", generation: 1, token: deliveryToken,
      batch_token: "batch-3", text: "Third while held"
    });
    expect(ans3.outcome).toBe("failed");

    // 2. Worker is held with provider_exhausted, NOT idle, with sanitized error persisted and audited.
    expect(env.store.worker("w-grok")!.hold_reason).toBe("provider_exhausted");
    const gen1 = env.store.latestGeneration("w-grok")!;
    expect(gen1.state).not.toBe("idle");
    expect(gen1.last_turn_outcome).toBe("error");
    expect(parseTurnErrorInfo(gen1.last_turn_error_json)).toEqual({
      kind: "provider_exhausted",
      method: "session/prompt",
      phase: "rejected",
      code: -32603,
      at: AT
    });
    expect(holdAction("provider_exhausted")).toBe("worker.resume");
    expect(holdRemedy("w-grok", "provider_exhausted", "grok")).toContain("tt server resume w-grok");

    // 3. Subsequent ticks / probes NEVER auto-release, never send automatic reminders, and never flip state back to idle.
    env.advance(10 * 60_000);
    await env.server.tick();
    await settle(30);
    expect(env.store.worker("w-grok")!.hold_reason).toBe("provider_exhausted");
    expect(env.store.latestGeneration("w-grok")!.generation).toBe(1);
    expect(env.store.latestGeneration("w-grok")!.state).not.toBe("idle");
    expect(submitted).toHaveLength(1);
    expect(env.store.db.prepare("SELECT COUNT(*) AS n FROM inputs WHERE worker_id = 'w-grok' AND source = 'held_reminder'").get()).toEqual({ n: 0 });
    const statusText = await env.captureServerStatus();
    expect(statusText).toContain("held: provider_exhausted");
    expect(statusText).toContain("tt server resume w-grok");
    expect(statusText).not.toContain(CANARY);

    // 4. Snapshot, chat roster, portal snapshot, and SSE stream all surface provider_exhausted hold + remedy cleanly.
    const workers = readServerWorkers(env.store.db);
    expect(workers[0]).toMatchObject({
      worker_id: "w-grok",
      hold_reason: "provider_exhausted",
      uncertain_inputs: 1,
      last_turn_outcome: "error",
      last_turn_error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603, at: AT }
    });
    expect(workers[0]!.start_error).toContain("Provider usage or quota exhausted");
    expect(workers[0]!.start_remedy).toContain("tt server resume w-grok");
    const portalSnap = buildPortalSnapshot(env.service, { kind: "ready", daemon: "running", workers }, OP, new Date(AT));
    expect(portalSnap.workers[0]).toMatchObject({
      id: "w-grok",
      hold_reason: "provider_exhausted",
      last_turn_outcome: "error",
      last_turn_error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603, at: AT }
    });
    // C01 / P01 / P02: while held, chat /who, portal worker, and paired room agent MUST NOT show a separate "last turn failed" label!
    expect("last_turn_error_label" in portalSnap.workers[0]!).toBe(false);
    const heldRoomAgent = portalSnap.rooms[0]?.agents.find((a) => a.id === "grok:w1");
    expect(heldRoomAgent).toBeDefined();
    expect("last_turn_error_label" in heldRoomAgent!).toBe(false);
    const heldLookups = createHeadlessLookups(env.commands, 0);
    const heldRouted = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers }, heldLookups);
    expect(headlessWhoLines(heldRouted.workers, (id) => id, new Date(AT))[0]).not.toContain("last turn failed");
    expect(portalSnap.needs.some((n) => n.kind === "held_worker" && n.subject_id === "w-grok")).toBe(true);

    // 5. Explicit operator resume starts generation 2 on the same session and NEVER replays uncertain in-1!
    const gen2Submits: string[] = [];
    const origStart = env.adapter.start.bind(env.adapter);
    let resumedSession: string | undefined;
    env.adapter.start = async (spec, generation, onSpawn, signal) => {
      resumedSession = spec.resume_session_id;
      const h = await origStart(spec, generation, onSpawn, signal) as FakeHandle;
      h.submit = async (input) => { gen2Submits.push(input.input_id); return "accepted"; };
      return h;
    };
    requestWorkerControl(env.store, "resume", "w-grok", OP, "2026-12-15T14:02:00.000Z");
    await env.server.tick();
    await until(() => env.store.latestGeneration("w-grok")?.generation === 2);
    await settle(40);
    expect(resumedSession).toBe("sess-grok-1");
    expect(gen2Submits).not.toContain(firstId);
    expect((env.store.db.prepare("SELECT state FROM inputs WHERE input_id = ?").get(firstId) as { state: string }).state).toBe("uncertain");
  });

  test("preserves stronger holds (bootstrap_failed and existing protocol_error), guards 129-turn eviction/delayed pre-start/duplicates/out-of-order, keeps bootstrap_failed live probe_gone, and stops auth_required from draining", async () => {
    const env = await makeEnv();
    // 1. Uncorrelated fabricated turn_completed AND absent ACP turn_started MUST NOT hold, persist, or wedge state to busy!
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: "fabricated-turn",
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    env.handle.emit({ type: "turn_started", native_turn_id: "absent" });
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: "absent",
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    await settle(20);
    expect(env.store.worker("w-grok")!.hold_reason).toBeNull();
    expect(env.store.latestGeneration("w-grok")!.state).toBe("idle");
    expect(env.store.latestGeneration("w-grok")!.last_turn_error_json).toBeNull();

    // 2. Eviction guard & stale prior start+rejection (NO compensating success!): first prompt fails (429), then 129 real turns evict it from the 128-entry seen ring,
    //    then both a direct late completion AND a stale turn_started(first)+rejection MUST be ignored without wedging state to busy!
    env.handle.submit = async () => "written";
    const first = await env.server.submit("w-grok", "first turn", "start_turn", "room");
    env.handle.emit({ type: "input", input_id: first.input_id, outcome: "uncertain", native_turn_id: first.input_id });
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: first.input_id,
      outcome: "error",
      error: { kind: "rate_limited", method: "session/prompt", phase: "rejected", code: 429 }
    });
    for (let i = 0; i < 129; i += 1) {
      const ok = await env.server.submit("w-grok", `ok ${i}`, "start_turn", "room");
      env.handle.emit({ type: "turn_started", native_turn_id: ok.input_id, input_id: ok.input_id });
      env.handle.emit({ type: "turn_completed", native_turn_id: ok.input_id, outcome: "success" });
    }
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: first.input_id,
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    env.handle.emit({ type: "turn_started", native_turn_id: first.input_id, input_id: first.input_id });
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: first.input_id,
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    await settle(20);
    expect(env.store.worker("w-grok")!.hold_reason).toBeNull();
    expect(env.store.latestGeneration("w-grok")!.state).toBe("idle");
    expect(env.store.latestGeneration("w-grok")!.last_turn_outcome).toBe("success");
    expect((env.store.db.prepare("SELECT state FROM inputs WHERE input_id = ?").get(first.input_id) as { state: string }).state).toBe("uncertain");

    // 2a. Duplicate turn_started(A) + rejected completion(A) after A already succeeded MUST NOT wedge busy or block a subsequent B provider_exhausted!
    {
      const envStaleStart = await makeEnv();
      envStaleStart.handle.submit = async () => "written";
      const a = await envStaleStart.server.submit("w-grok", "turn A", "start_turn", "room");
      envStaleStart.handle.emit({ type: "turn_started", native_turn_id: a.input_id, input_id: a.input_id });
      envStaleStart.handle.emit({ type: "turn_completed", native_turn_id: a.input_id, outcome: "success" });
      // Duplicate stale turn_started(A) + rejected completion(A) -> ignored, worker stays idle!
      envStaleStart.handle.emit({ type: "turn_started", native_turn_id: a.input_id, input_id: a.input_id });
      envStaleStart.handle.emit({
        type: "turn_completed",
        native_turn_id: a.input_id,
        outcome: "error",
        error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
      });
      expect(envStaleStart.store.worker("w-grok")!.hold_reason).toBeNull();
      expect(envStaleStart.store.latestGeneration("w-grok")!.state).toBe("idle");
      // Subsequent B pre-start provider_exhausted still holds cleanly!
      const b = await envStaleStart.server.submit("w-grok", "turn B", "start_turn", "room");
      envStaleStart.handle.emit({ type: "input", input_id: b.input_id, outcome: "uncertain", native_turn_id: b.input_id });
      envStaleStart.handle.emit({
        type: "turn_completed",
        native_turn_id: b.input_id,
        outcome: "error",
        error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
      });
      await until(() => envStaleStart.store.worker("w-grok")?.hold_reason === "provider_exhausted");
    }

    // 2b. Overlapping refused start B (rejected synchronously OR while A rejects during B's await) MUST preserve A's dispatch proof;
    //     and out-of-order settle where A's held submit resolves AFTER newer B returns written MUST preserve B's dispatch proof!
    {
      const envOverlapA = await makeEnv();
      let calls = 0;
      envOverlapA.handle.submit = async () => (++calls === 1 ? "written" : "rejected");
      const a = await envOverlapA.server.submit("w-grok", "prompt A", "start_turn", "room");
      expect(a.outcome).toBe("written");
      const b = await envOverlapA.server.submit("w-grok", "prompt B refused", "start_turn", "room");
      expect(b.outcome).toBe("rejected");
      envOverlapA.handle.emit({ type: "input", input_id: a.input_id, outcome: "uncertain", native_turn_id: a.input_id });
      envOverlapA.handle.emit({
        type: "turn_completed",
        native_turn_id: a.input_id,
        outcome: "error",
        error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
      });
      await until(() => envOverlapA.store.worker("w-grok")?.hold_reason === "provider_exhausted");
      expect(envOverlapA.store.latestGeneration("w-grok")!.state).not.toBe("idle");
    }
    {
      const envOverlapAwait = await makeEnv();
      let calls = 0;
      let releaseB!: () => void;
      envOverlapAwait.handle.submit = async () => {
        if (++calls === 1) return "written";
        await new Promise<void>((resolve) => { releaseB = resolve; });
        return "rejected";
      };
      const a = await envOverlapAwait.server.submit("w-grok", "prompt A", "start_turn", "room");
      expect(a.outcome).toBe("written");
      const bPromise = envOverlapAwait.server.submit("w-grok", "prompt B awaiting", "start_turn", "room");
      await until(() => typeof releaseB === "function");
      // A rejects with provider_exhausted WHILE B is still awaiting handle.submit!
      envOverlapAwait.handle.emit({ type: "input", input_id: a.input_id, outcome: "uncertain", native_turn_id: a.input_id });
      envOverlapAwait.handle.emit({
        type: "turn_completed",
        native_turn_id: a.input_id,
        outcome: "error",
        error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
      });
      releaseB();
      expect((await bPromise).outcome).toBe("rejected");
      await until(() => envOverlapAwait.store.worker("w-grok")?.hold_reason === "provider_exhausted");
      expect(envOverlapAwait.store.latestGeneration("w-grok")!.state).not.toBe("idle");
    }
    {
      // Hold A's submit promise, B returns written, A THEN returns written -> B's proof MUST survive!
      const envOutOfOrderSettle = await makeEnv();
      let calls = 0;
      let releaseA!: () => void;
      envOutOfOrderSettle.handle.submit = async () => {
        if (++calls === 1) {
          await new Promise<void>((resolve) => { releaseA = resolve; });
          return "written";
        }
        return "written";
      };
      const aPromise = envOutOfOrderSettle.server.submit("w-grok", "prompt A held", "start_turn", "room");
      await until(() => typeof releaseA === "function");
      const b = await envOutOfOrderSettle.server.submit("w-grok", "prompt B newer", "start_turn", "room");
      expect(b.outcome).toBe("written");
      releaseA();
      expect((await aPromise).outcome).toBe("written");
      envOutOfOrderSettle.handle.emit({ type: "input", input_id: b.input_id, outcome: "uncertain", native_turn_id: b.input_id });
      envOutOfOrderSettle.handle.emit({
        type: "turn_completed",
        native_turn_id: b.input_id,
        outcome: "error",
        error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
      });
      await until(() => envOutOfOrderSettle.store.worker("w-grok")?.hold_reason === "provider_exhausted");
      expect(envOutOfOrderSettle.store.latestGeneration("w-grok")!.state).not.toBe("idle");
    }

    // 2c. Baseline preservation for all harnesses: non-active completion still completes its own journal row,
    //     and duplicate bootstrap completion still holds bootstrap_failed when enrollment is missing!
    {
      const envBase = await makeEnv();
      envBase.handle.submit = async () => "accepted";
      const t1 = await envBase.server.submit("w-grok", "turn 1", "start_turn", "room");
      envBase.store.updateInput(t1.input_id, "w-grok", 1, "accepted", AT, "native-t1");
      const t2 = await envBase.server.submit("w-grok", "turn 2", "start_turn", "room");
      envBase.handle.emit({ type: "turn_started", native_turn_id: t2.input_id, input_id: t2.input_id });
      // Non-active ordinary completion for native-t1 while t2 is active -> still marks t1 completed without clearing active t2!
      envBase.handle.emit({ type: "turn_completed", native_turn_id: "native-t1", outcome: "success" });
      expect(envBase.store.db.prepare("SELECT state, turn_outcome FROM inputs WHERE input_id = ?").get(t1.input_id))
        .toEqual({ state: "completed", turn_outcome: "success" });
      expect(envBase.store.latestGeneration("w-grok")!.state).toBe("busy");
      envBase.handle.emit({ type: "turn_completed", native_turn_id: t2.input_id, outcome: "success" });
      expect(envBase.store.latestGeneration("w-grok")!.state).toBe("idle");

      // Duplicate bootstrap completion: first completion arrives before inputs row is written (race), second duplicate triggers checkBootstrap -> bootstrap_failed!
      envBase.handle.emit({ type: "turn_completed", native_turn_id: "boot-race-1", outcome: "error" });
      expect(envBase.store.worker("w-grok")!.hold_reason).toBeNull();
      envBase.store.journalInput({ input_id: "boot-race-1", worker_id: "w-grok", generation: 1, mode: "start_turn", source: "bootstrap", created_at: AT });
      envBase.store.updateInput("boot-race-1", "w-grok", 1, "accepted", AT, "boot-race-1");
      envBase.handle.emit({ type: "turn_completed", native_turn_id: "boot-race-1", outcome: "error" });
      expect(envBase.store.worker("w-grok")!.hold_reason).toBe("bootstrap_failed");
    }

    // 3. Delayed prior pre-start rejection arriving while the NEXT prompt awaits turn_started MUST be ignored!
    const prior = await env.server.submit("w-grok", "prior prompt", "start_turn", "room");
    env.handle.emit({ type: "input", input_id: prior.input_id, outcome: "uncertain", native_turn_id: prior.input_id });
    const nextPrompt = await env.server.submit("w-grok", "next prompt", "start_turn", "room");
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: prior.input_id,
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    await settle(20);
    expect(env.store.worker("w-grok")!.hold_reason).toBeNull();
    expect(env.store.latestGeneration("w-grok")!.last_turn_outcome).toBe("success");
    // Now nextPrompt starts and finishes cleanly; out-of-order and duplicate completions are ignored!
    env.handle.emit({ type: "turn_started", native_turn_id: nextPrompt.input_id, input_id: nextPrompt.input_id });
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: prior.input_id,
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    expect(env.store.worker("w-grok")!.hold_reason).toBeNull();
    env.handle.emit({ type: "turn_completed", native_turn_id: nextPrompt.input_id, outcome: "success" });
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: nextPrompt.input_id,
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    await settle(20);
    expect(env.store.worker("w-grok")!.hold_reason).toBeNull();
    expect(env.store.latestGeneration("w-grok")!.last_turn_outcome).toBe("success");

    // 4. Bootstrap turn failing with provider_exhausted preserves bootstrap_failed (stronger hold)
    //    AND reconcileWorker still probes a live bootstrap_failed handle to probe_gone!
    const boot = await env.server.submit("w-grok", "bootstrap", "start_turn", "bootstrap");
    env.handle.emit({ type: "input", input_id: boot.input_id, outcome: "uncertain", native_turn_id: boot.input_id });
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: boot.input_id,
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    await settle(30);
    expect(env.store.worker("w-grok")!.hold_reason).toBe("bootstrap_failed");

    const envBootProbe = await makeEnv();
    envBootProbe.store.hold("w-grok", "bootstrap_failed", AT);
    envBootProbe.handle.liveness = "gone";
    await envBootProbe.server.tick();
    await settle(20);
    const endedBoot = envBootProbe.store.latestGeneration("w-grok")!;
    expect(endedBoot.ended_at).not.toBeNull();
    expect(endedBoot.exit_json).toContain("probe_gone");

    // 4b. D07: if provider_exhausted hold lands while handle.probe() is in flight, resolving probe("alive") MUST NOT overwrite state back to idle!
    const envProbeRace = await makeEnv();
    let releaseProbe!: (val: "alive" | "gone" | "unknown") => void;
    envProbeRace.handle.probe = () => new Promise((resolve) => { releaseProbe = resolve; });
    envProbeRace.store.updateGeneration("w-grok", 1, { state: "busy" });
    const tickPromise = envProbeRace.server.tick();
    await until(() => typeof releaseProbe === "function");
    envProbeRace.store.hold("w-grok", "provider_exhausted", AT);
    releaseProbe("alive");
    await tickPromise;
    expect(envProbeRace.store.latestGeneration("w-grok")!.state).toBe("busy");

    // 5. Existing stronger hold (protocol_error) is NEVER overwritten by provider_exhausted!
    const env2 = await makeEnv();
    env2.handle.submit = async () => "written";
    const heldIn = await env2.server.submit("w-grok", "before hold", "start_turn", "room");
    env2.store.hold("w-grok", "protocol_error", AT);
    env2.handle.emit({ type: "input", input_id: heldIn.input_id, outcome: "uncertain", native_turn_id: heldIn.input_id });
    env2.handle.emit({
      type: "turn_completed",
      native_turn_id: heldIn.input_id,
      outcome: "error",
      error: { kind: "provider_exhausted", method: "session/prompt", phase: "rejected", code: -32603 }
    });
    await settle(20);
    expect(env2.store.worker("w-grok")!.hold_reason).toBe("protocol_error");

    // 6. Correlated ACP -32000 auth rejection reports auth_required BEFORE idle/drain so a queued second input is NEVER dispatched!
    const envAuth = await makeEnv();
    const authSubmitted: string[] = [];
    let rejectFirstAuth: (() => void) | null = null;
    envAuth.handle.submit = async (input) => {
      authSubmitted.push(input.input_id);
      if (authSubmitted.length === 1) {
        rejectFirstAuth = () => {
          envAuth.handle.emit({ type: "input", input_id: input.input_id, outcome: "uncertain", native_turn_id: input.input_id });
          envAuth.handle.emit({ type: "state", state: "auth_required" });
          envAuth.handle.emit({
            type: "turn_completed",
            native_turn_id: input.input_id,
            outcome: "error",
            error: { kind: "auth_required", method: "session/prompt", phase: "rejected", code: -32000 }
          });
        };
        return "written";
      }
      return "accepted";
    };
    envAuth.seedBatch("auth-b1", "Auth prompt 1");
    envAuth.seedBatch("auth-b2", "Auth prompt 2");
    expect(envAuth.server.acceptIntake({
      type: "deliver", worker_id: "w-grok", generation: 1, token: envAuth.deliveryToken,
      batch_token: "auth-b1", text: "Auth prompt 1"
    }).outcome).toBe("queued");
    expect(envAuth.server.acceptIntake({
      type: "deliver", worker_id: "w-grok", generation: 1, token: envAuth.deliveryToken,
      batch_token: "auth-b2", text: "Auth prompt 2"
    }).outcome).toBe("queued");
    await until(() => rejectFirstAuth !== null);
    rejectFirstAuth!();
    await settle(60);
    expect(authSubmitted).toHaveLength(1);
    expect(envAuth.store.latestGeneration("w-grok")!.state).toBe("auth_required");
    expect(envAuth.store.latestGeneration("w-grok")!.last_turn_outcome).toBe("error");
    expect(parseTurnErrorInfo(envAuth.store.latestGeneration("w-grok")!.last_turn_error_json)?.kind).toBe("auth_required");

    // 6b. Direct-handle unjournalled turn with independent state: auth_required before turn_completed preserves
    //     auth_required and leaves queued intake untouched WITHOUT trusting or persisting unproven error metadata!
    const envDirectAuth = await makeEnv();
    const directSubmits: string[] = [];
    envDirectAuth.handle.submit = async (input) => {
      directSubmits.push(input.input_id);
      return "accepted";
    };
    envDirectAuth.handle.emit({ type: "turn_started", native_turn_id: "direct", input_id: "direct" });
    envDirectAuth.seedBatch("direct-auth-b1", "Queued behind direct turn");
    expect(envDirectAuth.server.acceptIntake({
      type: "deliver", worker_id: "w-grok", generation: 1, token: envDirectAuth.deliveryToken,
      batch_token: "direct-auth-b1", text: "Queued behind direct turn"
    }).outcome).toBe("queued");
    await settle(20);
    expect(directSubmits).toHaveLength(0);
    envDirectAuth.handle.emit({ type: "input", input_id: "direct", outcome: "uncertain", native_turn_id: "direct" });
    envDirectAuth.handle.emit({ type: "state", state: "auth_required" });
    envDirectAuth.handle.emit({
      type: "turn_completed",
      native_turn_id: "direct",
      outcome: "error",
      error: { kind: "auth_required", method: "session/prompt", phase: "rejected", code: -32000 }
    });
    await settle(60);
    expect(directSubmits).toHaveLength(0);
    const directGen = envDirectAuth.store.latestGeneration("w-grok")!;
    expect(directGen.state).toBe("auth_required");
    expect(directGen.last_turn_outcome).toBeNull();
    expect(directGen.last_turn_error_json).toBeNull();
    expect(envDirectAuth.store.db.prepare("SELECT state FROM inputs WHERE batch_token = 'direct-auth-b1'").get()).toEqual({ state: "journalled" });
  });

  test("generic/rate-limited errors stay unheld, display separately from idle across CLI/chat/portal/SSE reconnect, clear stale error on unclassified error, stay distinct after success, and never leak canary secrets", async () => {
    const env = await makeEnv();
    env.handle.submit = async () => "written";
    // Pre-start 429 rate_limited error (with extra canary field on event.error to verify stripping!).
    const r429 = await env.server.submit("w-grok", `Prompt ${CANARY}`, "start_turn", "room");
    env.handle.emit({ type: "input", input_id: r429.input_id, outcome: "uncertain", native_turn_id: r429.input_id });
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: r429.input_id,
      outcome: "error",
      error: { kind: "rate_limited", method: "session/prompt", phase: "rejected", code: 429, message: CANARY } as never
    });
    await settle(30);

    // Not held; process stays idle while last turn failure is surfaced separately!
    expect(env.store.worker("w-grok")!.hold_reason).toBeNull();
    const workersErr = readServerWorkers(env.store.db);
    expect(workersErr[0]).toMatchObject({
      hold_reason: null,
      generation: { state: "idle" },
      last_turn_outcome: "error",
      last_turn_error: { kind: "rate_limited", method: "session/prompt", phase: "rejected", code: 429, at: AT }
    });
    expect(formatTurnErrorLabel(workersErr[0]!.last_turn_error!)).toBe("rate limited (code 429)");

    // Chat roster displays ready (idle) separately from last turn failed!
    const lookups = createHeadlessLookups(env.commands, 0);
    const routedErr = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: workersErr }, lookups);
    const chatLinesErr = headlessWhoLines(routedErr.workers, (id) => id, new Date(AT));
    expect(chatLinesErr[0]).toContain("ready");
    expect(chatLinesErr[0]).toContain("last turn failed: rate limited (code 429)");

    // CLI status shows idle process liveness separately from last turn failed, with zero canary!
    const cliStatusErr = await env.captureServerStatus();
    expect(cliStatusErr).toContain("#1 idle");
    expect(cliStatusErr).toContain("last turn failed: rate limited (code 429)");
    expect(cliStatusErr).not.toContain(CANARY);

    // Portal snapshot (worker + paired room agent P01/P02) & SSE stream reconnect deliver sanitized fields with ZERO canary secret!
    const snapErr = buildPortalSnapshot(env.service, { kind: "ready", daemon: "running", workers: workersErr }, OP, new Date(AT));
    expect(snapErr.workers[0]).toMatchObject({
      generation_state: "idle",
      last_turn_outcome: "error",
      last_turn_error_label: "rate limited (code 429)"
    });
    expect(snapErr.rooms[0]?.agents.find((a) => a.id === "grok:w1")).toMatchObject({
      last_turn_outcome: "error",
      last_turn_error_label: "rate limited (code 429)"
    });
    const allowed = new Set<PortalDataSection>(["workers", "needs", "rooms"]);
    const stream = new PortalStream({
      dataDir: env.dataDir,
      readSnapshot: () => snapErr,
      readRoomEvents: () => [],
      readEventCursor: () => 0
    });
    cleanup.push(() => stream.close());
    const initial = stream.getSnapshot(allowed) as { workers: Array<Record<string, unknown>> };
    expect(initial.workers[0]).toMatchObject({
      last_turn_outcome: "error",
      last_turn_error_label: "rate limited (code 429)"
    });
    const reconnectEvents: PortalStreamEnvelope[] = [];
    const unsub = stream.subscribe({
      after: 99,
      launch: "previous-launch",
      allowedData: allowed,
      onEvent: (event) => reconnectEvents.push(event)
    });
    unsub();
    expect(reconnectEvents.some((e) => e.kind === "reset")).toBe(true);
    const resetSnap = stream.getSnapshot(allowed) as { workers: Array<Record<string, unknown>> };
    expect(resetSnap.workers[0]).toMatchObject({
      last_turn_outcome: "error",
      last_turn_error_label: "rate limited (code 429)"
    });
    expect(JSON.stringify(reconnectEvents)).not.toContain(CANARY);

    // Canary secret is 100% absent from DB rows, turn log, snapshot, and SSE!
    const dbDump = JSON.stringify([
      env.store.db.prepare("SELECT * FROM generations").all(),
      env.store.db.prepare("SELECT * FROM audit").all(),
      env.store.db.prepare("SELECT * FROM inputs").all()
    ]);
    expect(dbDump).not.toContain(CANARY);
    const turnLog = workerTurnLogPath(env.stateDir, "w-grok");
    if (fs.existsSync(turnLog)) expect(fs.readFileSync(turnLog, "utf8")).not.toContain(CANARY);
    expect(JSON.stringify(workersErr)).not.toContain(CANARY);
    expect(JSON.stringify(snapErr)).not.toContain(CANARY);
    expect(JSON.stringify(initial)).not.toContain(CANARY);

    // Later unclassified error (e.g. max_tokens with no error metadata) MUST NOT show stale 429 rate limited across CLI/chat/portal!
    const rUnclassified = await env.server.submit("w-grok", "max tokens turn", "start_turn", "room");
    env.handle.emit({ type: "turn_started", native_turn_id: rUnclassified.input_id, input_id: rUnclassified.input_id });
    env.handle.emit({ type: "turn_completed", native_turn_id: rUnclassified.input_id, outcome: "error" });
    await settle(30);
    const workersUnclassified = readServerWorkers(env.store.db);
    expect(workersUnclassified[0]!.last_turn_outcome).toBe("error");
    expect(workersUnclassified[0]!.last_turn_error).toBeUndefined();
    const routedUnclassified = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: workersUnclassified }, lookups);
    expect(headlessWhoLines(routedUnclassified.workers, (id) => id, new Date(AT))[0]).not.toContain("rate limited");
    const snapUnclassified = buildPortalSnapshot(env.service, { kind: "ready", daemon: "running", workers: workersUnclassified }, OP, new Date(AT));
    expect("last_turn_error_label" in snapUnclassified.workers[0]!).toBe(false);
    const cliStatusUnclassified = await env.captureServerStatus();
    expect(cliStatusUnclassified).not.toContain("rate limited");

    // Re-trigger a 429, then follow with a successful turn -> last_turn_outcome="success", preserves history without attributing it!
    const r429b = await env.server.submit("w-grok", "second 429", "start_turn", "room");
    env.handle.emit({ type: "input", input_id: r429b.input_id, outcome: "uncertain", native_turn_id: r429b.input_id });
    env.handle.emit({
      type: "turn_completed",
      native_turn_id: r429b.input_id,
      outcome: "error",
      error: { kind: "rate_limited", method: "session/prompt", phase: "rejected", code: 429 }
    });
    const rOk = await env.server.submit("w-grok", "ok turn", "start_turn", "room");
    env.handle.emit({ type: "turn_started", native_turn_id: rOk.input_id, input_id: rOk.input_id });
    env.handle.emit({ type: "turn_completed", native_turn_id: rOk.input_id, outcome: "success" });
    await settle(30);
    const workersOk = readServerWorkers(env.store.db);
    expect(workersOk[0]!.last_turn_outcome).toBe("success");
    expect(workersOk[0]!.last_turn_error).toEqual({ kind: "rate_limited", method: "session/prompt", phase: "rejected", code: 429, at: AT });
    const routedOk = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: workersOk }, lookups);
    expect(headlessWhoLines(routedOk.workers, (id) => id, new Date(AT))[0]).not.toContain("last turn failed");
    const snapOk = buildPortalSnapshot(env.service, { kind: "ready", daemon: "running", workers: workersOk }, OP, new Date(AT));
    expect(snapOk.workers[0]!.last_turn_outcome).toBe("success");
    expect(snapOk.workers[0]!.last_turn_error).toBeDefined();
    expect("last_turn_error_label" in snapOk.workers[0]!).toBe(false);
    expect("last_turn_error_label" in (snapOk.rooms[0]?.agents.find((a) => a.id === "grok:w1") ?? {})).toBe(false);
    const cliStatusOk = await env.captureServerStatus();
    expect(cliStatusOk).toContain("#1 idle");
    expect(cliStatusOk).not.toContain("last turn failed");

    // Malformed / control / canary `at` and junk `last_turn_outcome` (S04/S06) persisted directly in SQLite are rejected on read in snapshot & SSE!
    env.store.db.prepare("UPDATE generations SET last_turn_outcome = ?, last_turn_error_json = ? WHERE worker_id = 'w-grok' AND generation = 1")
      .run(`bogus_${CANARY}`, JSON.stringify({ kind: "rate_limited", method: "session/prompt", phase: "rejected", code: 429, at: `bad\u0007${CANARY}` }));
    const workersBadAt = readServerWorkers(env.store.db);
    expect(workersBadAt[0]!.last_turn_outcome).toBeUndefined();
    expect(workersBadAt[0]!.last_turn_error).toBeUndefined();
    const snapBadAt = buildPortalSnapshot(env.service, { kind: "ready", daemon: "running", workers: workersBadAt }, OP, new Date(AT));
    expect("last_turn_outcome" in snapBadAt.workers[0]!).toBe(false);
    expect("last_turn_error" in snapBadAt.workers[0]!).toBe(false);
    expect("last_turn_error_label" in snapBadAt.workers[0]!).toBe(false);
    const badStream = new PortalStream({
      dataDir: env.dataDir,
      readSnapshot: () => snapBadAt,
      readRoomEvents: () => [],
      readEventCursor: () => 0
    });
    cleanup.push(() => badStream.close());
    const badInitial = badStream.getSnapshot(allowed);
    expect(JSON.stringify([workersBadAt, snapBadAt, badInitial])).not.toContain(CANARY);
  });

  test("revalidates and strips extra keys on read, rejects malformed/canary timestamps, and handles legacy DBs without migration 18 columns", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-acp-legacy-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dbPath = path.join(root, "legacy.sqlite");
    const db = openSqlite(dbPath);
    cleanup.push(() => { db.close(); });
    db.exec(`
      CREATE TABLE workers (
        worker_id TEXT PRIMARY KEY, spec_json TEXT NOT NULL, desired TEXT NOT NULL,
        desired_version INTEGER NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
        hold_reason TEXT, next_start_at TEXT, fresh_next INTEGER NOT NULL DEFAULT 0, restart_next INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE generations (
        worker_id TEXT NOT NULL, generation INTEGER NOT NULL, pid INTEGER, process_started_at TEXT, pgid INTEGER,
        session_id TEXT, state TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, exit_json TEXT, last_model_activity_at TEXT,
        PRIMARY KEY (worker_id, generation)
      );
      CREATE TABLE inputs (
        input_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, generation INTEGER NOT NULL, mode TEXT NOT NULL,
        source TEXT NOT NULL, state TEXT NOT NULL, native_turn_id TEXT, turn_outcome TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE approvals (
        approval_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, generation INTEGER NOT NULL, native_request_id TEXT NOT NULL,
        tool TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL, requested_at TEXT NOT NULL, decided_by TEXT, decided_at TEXT, answer_status TEXT
      );
      CREATE TABLE audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, worker_id TEXT, detail TEXT
      );
      CREATE TABLE control_requests (
        request_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL
      );
    `);
    const spec: WorkerSpec = { worker_id: "w-legacy", harness: "grok", cwd: root, permissions: { harness: "grok" }, env: [] };
    db.prepare("INSERT INTO workers VALUES (?, ?, 'running', 1, ?, ?, NULL, NULL, 0, 0)").run("w-legacy", JSON.stringify(spec), OP, AT);
    db.prepare("INSERT INTO generations VALUES ('w-legacy', 1, 100, 't0', 100, 's1', 'idle', ?, NULL, NULL, ?)").run(AT, AT);
    const workers = readServerWorkers(db);
    expect(workers).toHaveLength(1);
    expect(workers[0]!.last_turn_outcome).toBeUndefined();
    expect(workers[0]!.last_turn_error).toBeUndefined();

    // Strict read revalidation strips arbitrary secret fields and rejects invalid kinds/methods/codes/timestamps.
    const sanitized = parseTurnErrorInfo(JSON.stringify({
      kind: "rejected", method: "session/prompt", phase: "rejected", code: -32603, at: AT,
      message: CANARY, stack: CANARY, data: { secret: CANARY }
    }));
    expect(sanitized).toEqual({ kind: "rejected", method: "session/prompt", phase: "rejected", code: -32603, at: AT });
    expect(JSON.stringify(sanitized)).not.toContain(CANARY);
    expect(parseTurnErrorInfo({ kind: "bogus", method: "session/prompt", phase: "rejected", code: 1, at: AT })).toBeNull();
    expect(parseTurnErrorInfo({ kind: "rejected", method: "other", phase: "rejected", code: 1, at: AT })).toBeNull();
    expect(parseTurnErrorInfo({ kind: "rejected", method: "session/prompt", phase: "rejected", code: 1.5, at: AT })).toBeNull();
    expect(parseTurnErrorInfo({ kind: "rejected", method: "session/prompt", phase: "rejected", code: 1, at: CANARY })).toBeNull();
    expect(parseTurnErrorInfo({ kind: "rejected", method: "session/prompt", phase: "rejected", code: 1, at: "2026-12-15T14:00:00Z" })).toBeNull();
    expect(parseTurnErrorInfo({ kind: "rejected", method: "session/prompt", phase: "rejected", code: 1, at: "2026-02-30T00:00:00.000Z" })).toBeNull();
    expect(parseTurnErrorInfo({ kind: "rejected", method: "session/prompt", phase: "rejected", code: 1, at: `${AT}\n${CANARY}` })).toBeNull();
    expect(parseTurnOutcome("success")).toBe("success");
    expect(parseTurnOutcome("error")).toBe("error");
    expect(parseTurnOutcome("interrupted")).toBe("interrupted");
    expect(parseTurnOutcome("bogus")).toBeNull();
    expect(parseTurnOutcome("")).toBeNull();
    expect(parseTurnOutcome(CANARY)).toBeNull();
  });
});
