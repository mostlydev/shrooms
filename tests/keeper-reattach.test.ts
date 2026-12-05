import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  TalkingStickCommands,
  TalkingStickService,
  type NativeWakeRequest,
  type NativeWakeResult,
  type VisitorReturnAddressInput
} from "../src/index.js";
import { deriveCommandLabel } from "../src/identity.js";
import { createDefaultKeeperSessionProofVerifier } from "../src/keeper-session-proof.js";
import type { ProcessInspection, ProcessInspector } from "../src/process-utils.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleKeeperCommand } from "../src/cli/room-admin.js";
import { createKeeperPicker, keeperListHint, renderKeeperPicker } from "../src/cli/keeper-picker.js";
import { setKeeperLabel, setKeeperLines, type SetStatusView } from "../src/cli/set-status.js";
import { renderSetPanel, type SetPanel } from "../src/cli/set-panel.js";
import type { ChatFormatContext } from "../src/cli/chat-format.js";
import type { Runtime } from "../src/cli/runtime.js";
import {
  AuthModeError,
  type Capabilities,
  type Harness,
  type HarnessAdapter,
  type SpawnedProcess,
  type WorkerEvent,
  type WorkerHandle,
  type WorkerSpec
} from "../src/server/adapter.js";
import { Server, type ServerOptions } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import type { KeeperListEntry, SetKeeperState } from "../src/types.js";

const HOST = "reattach-host";
const OPERATOR = "human:operator";
const MEMBER = "agy:worker";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeClaudeSessionFile(
  claudeConfigDir: string,
  pid: number,
  payload: Record<string, unknown>
): string {
  const sessionsDir = path.join(claudeConfigDir, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const filePath = path.join(sessionsDir, `${pid}.json`);
  fs.writeFileSync(filePath, JSON.stringify(payload), "utf8");
  return filePath;
}

function fakeInspector(entries: Map<number, ProcessInspection | null | undefined>): ProcessInspector {
  return {
    inspect(pid: number) {
      return entries.get(pid) ?? null;
    }
  };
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

class ScriptedAdapter implements HarnessAdapter {
  private scripts = new Map<string, Array<{ kind: "ok"; session?: string } | { kind: "error"; error: Error }>>();
  constructor(readonly harness: Harness, private readonly allocPid: () => number) {}
  capabilities(): Capabilities { return { prompt: true, resume: true, interrupt: true, approvals: true }; }
  queue(workerId: string, ...outcomes: Array<{ kind: "ok"; session?: string } | { kind: "error"; error: Error }>): void {
    const existing = this.scripts.get(workerId) ?? [];
    existing.push(...outcomes);
    this.scripts.set(workerId, existing);
  }
  async start(spec: WorkerSpec, generation: number, onSpawn: (process: SpawnedProcess) => void): Promise<WorkerHandle> {
    const next = this.scripts.get(spec.worker_id)?.shift() ?? { kind: "ok" as const };
    if (next.kind === "error") throw next.error;
    const pid = this.allocPid();
    onSpawn({ pid, pgid: pid, processStartedAt: `started-${pid}` });
    return new SimulatedHandle(spec, generation, pid, next.session ?? spec.resume_session_id ?? `sess-${spec.worker_id}-${generation}`);
  }
}

function startSimulatedServer(
  dataDir: string,
  service: TalkingStickService,
  adapter: ScriptedAdapter,
  options: Partial<ServerOptions> = {}
) {
  const store = new ServerStore(serverDatabasePath(dataDir));
  const server = new Server({
    store,
    adapters: { [adapter.harness]: adapter },
    bridge: createRoomBridge(service, { hostId: HOST }),
    processLiveness: () => "gone",
    ...options
  });
  server.reconcileStartup();
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await server.shutdown();
    store.close();
  };
  cleanup.push(stop);
  return { store, server, stop };
}

function captureStdout(): () => string {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  cleanup.push(() => { process.stdout.write = origWrite; });
  return () => chunks.join("");
}

describe("Gate (c) service-side native session ownership proof", () => {
  test("recognizes Claude CLI, versioned native binary, and macOS Desktop Claude Code paths, and rejects spoofed commands", () => {
    expect(deriveCommandLabel("claude --resume abc")).toBe("claude");
    expect(deriveCommandLabel("/Users/op/.local/share/claude/versions/2.1.337 -p")).toBe("claude");
    expect(
      deriveCommandLabel(
        "/Users/op/Library/Application Support/Claude/claude-code/2.1.335/b86f1352acdc/claude.app/Contents/MacOS/claude --output-format stream-json"
      )
    ).toBe("claude");
    expect(
      deriveCommandLabel(
        "/usr/bin/node /Users/op/Library/Application Support/Claude/claude-code/2.1.335/b86f/claude.app/Contents/MacOS/claude"
      )
    ).toBe("node");
    expect(deriveCommandLabel("/bin/sh -c /Users/op/claude.app/Contents/MacOS/claude")).toBe("sh");
  });

  test("verifies valid claude_inbox session file + OS inspection, including symlinked socket parent normalization", () => {
    const dir = makeTempDir("tt-proof-ok-");
    const claudeDir = path.join(dir, "claude-config");
    const realSocks = path.join(dir, "real-socks");
    const linkedSocks = path.join(dir, "linked-socks");
    fs.mkdirSync(realSocks, { recursive: true });
    fs.symlinkSync(realSocks, linkedSocks);

    const startIso = "2026-12-05T05:52:10.000Z";
    const startMs = Date.parse(startIso);
    const pid = 4321;
    writeClaudeSessionFile(claudeDir, pid, {
      pid,
      sessionId: "sess-abc-123",
      messagingSocketPath: path.join(linkedSocks, "4321.sock"),
      startedAt: startMs + 3_500,
      procStart: "Sat Dec  5 05:52:10 2026"
    });

    const verifier = createDefaultKeeperSessionProofVerifier({
      env: { CLAUDE_CONFIG_DIR: claudeDir },
      inspector: fakeInspector(new Map([
        [pid, {
          pid,
          ppid: 1,
          startTime: startIso,
          command: "/Users/op/Library/Application Support/Claude/claude-code/2.1.335/b86f/claude.app/Contents/MacOS/claude --output-format stream-json"
        }]
      ]))
    });

    expect(verifier({
      transport: "claude_inbox",
      harness_session_id: "harness:sess-abc-123",
      host_id: HOST,
      pid,
      process_started_at: startIso,
      address: path.join(realSocks, "4321.sock")
    })).toBe(true);
  });

  test("fails closed on missing file, symlinked file, wrong uid, oversized file, malformed JSON, mismatched fields, stale start time, non-claude process, or codex_queue", () => {
    const dir = makeTempDir("tt-proof-fail-");
    const claudeDir = path.join(dir, "claude-config");
    const pid = 4400;
    const startIso = "2026-12-05T05:52:10.000Z";
    const startMs = Date.parse(startIso);
    const sock = path.join(dir, "4400.sock");
    const baseInput = {
      transport: "claude_inbox" as const,
      harness_session_id: "harness:sess-4400",
      host_id: HOST,
      pid,
      process_started_at: startIso,
      address: sock
    };
    const claudeInspect = new Map<number, ProcessInspection>([
      [pid, { pid, ppid: 1, startTime: startIso, command: "/Users/op/.local/share/claude/versions/2.1.337 -p" }]
    ]);

    const makeVerifier = (overrides: Parameters<typeof createDefaultKeeperSessionProofVerifier>[0] = {}) =>
      createDefaultKeeperSessionProofVerifier({
        env: { CLAUDE_CONFIG_DIR: claudeDir },
        inspector: fakeInspector(claudeInspect),
        ...overrides
      });

    // Missing session file
    expect(makeVerifier()(baseInput)).toBe(false);

    // Valid baseline
    const filePath = writeClaudeSessionFile(claudeDir, pid, {
      pid,
      sessionId: "sess-4400",
      messagingSocketPath: sock,
      startedAt: startMs + 2_000
    });
    expect(makeVerifier()(baseInput)).toBe(true);

    // codex_queue always fails closed
    expect(makeVerifier()({ ...baseInput, transport: "codex_queue", address: "sess-4400" })).toBe(false);

    // Wrong UID on POSIX
    if (process.platform !== "win32") {
      expect(makeVerifier({ getuid: () => (process.getuid?.() ?? 501) + 1 })(baseInput)).toBe(false);
    }

    // Non-claude OS command
    expect(makeVerifier({
      inspector: fakeInspector(new Map([[pid, { pid, ppid: 1, startTime: startIso, command: "/usr/bin/node evil.js" }]]))
    })(baseInput)).toBe(false);

    // OS startTime mismatch
    expect(makeVerifier({
      inspector: fakeInspector(new Map([[pid, { pid, ppid: 1, startTime: "2026-12-05T06:00:00.000Z", command: "claude" }]]))
    })(baseInput)).toBe(false);

    // Wrong pid inside JSON
    writeClaudeSessionFile(claudeDir, pid, { pid: pid + 1, sessionId: "sess-4400", messagingSocketPath: sock, startedAt: startMs });
    expect(makeVerifier()(baseInput)).toBe(false);

    // Wrong sessionId
    writeClaudeSessionFile(claudeDir, pid, { pid, sessionId: "sess-other", messagingSocketPath: sock, startedAt: startMs });
    expect(makeVerifier()(baseInput)).toBe(false);

    // Wrong messagingSocketPath
    writeClaudeSessionFile(claudeDir, pid, { pid, sessionId: "sess-4400", messagingSocketPath: path.join(dir, "other.sock"), startedAt: startMs });
    expect(makeVerifier()(baseInput)).toBe(false);

    // Stale startedAt (> 30s off OS process_started_at — recycled PID)
    writeClaudeSessionFile(claudeDir, pid, { pid, sessionId: "sess-4400", messagingSocketPath: sock, startedAt: startMs - 60_000 });
    expect(makeVerifier()(baseInput)).toBe(false);

    // Missing both startedAt and procStart
    writeClaudeSessionFile(claudeDir, pid, { pid, sessionId: "sess-4400", messagingSocketPath: sock });
    expect(makeVerifier()(baseInput)).toBe(false);

    // Malformed JSON
    fs.writeFileSync(filePath, "{not-json", "utf8");
    expect(makeVerifier()(baseInput)).toBe(false);

    // Oversized file (> 64 KiB)
    fs.writeFileSync(filePath, JSON.stringify({
      pid,
      sessionId: "sess-4400",
      messagingSocketPath: sock,
      startedAt: startMs,
      pad: "x".repeat(70_000)
    }), "utf8");
    expect(makeVerifier()(baseInput)).toBe(false);

    // Symlinked session file
    const targetFile = path.join(dir, "target.json");
    fs.writeFileSync(targetFile, JSON.stringify({ pid, sessionId: "sess-4400", messagingSocketPath: sock, startedAt: startMs }), "utf8");
    fs.unlinkSync(filePath);
    fs.symlinkSync(targetFile, filePath);
    expect(makeVerifier()(baseInput)).toBe(false);
  });
});

describe("Keeper in-place reattach on restart", () => {
  test("reattaches after keeper harness restarts while server stays unchanged, preserving designations and delivering only definitely-unsent rows", async () => {
    const dir = makeTempDir("tt-reattach-keeper-only-");
    const dataDir = path.join(dir, "data");
    const workspace = path.join(dir, "repo");
    const claudeDir = path.join(dir, "claude-config");
    fs.mkdirSync(workspace, { recursive: true });

    const pid1 = 2001;
    const pid2 = 2002;
    const start1 = "2026-12-05T05:00:00.000Z";
    const start2 = "2026-12-05T05:10:00.000Z";
    const sock1 = path.join(dir, "2001.sock");
    const sock2 = path.join(dir, "2002.sock");
    const sessionId = "keeper-session-1";
    const agentId = "claude:keeper01";

    const livePids = new Map<number, ProcessInspection>([
      [pid1, { pid: pid1, ppid: 1, startTime: start1, command: "/Users/op/.local/share/claude/versions/2.1.337 -p" }]
    ]);
    const deliveries: NativeWakeRequest[] = [];
    let nextOutcome: NativeWakeResult = { outcome: "queued" };

    const service = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = (proc.harness_process_started_at ?? proc.process_started_at)?.trim();
        const live = pid ? livePids.get(pid) : undefined;
        return live && live.startTime === started ? "alive" : "gone";
      },
      keeperSessionProof: createDefaultKeeperSessionProofVerifier({
        env: { CLAUDE_CONFIG_DIR: claudeDir },
        inspector: fakeInspector(livePids)
      }),
      nativeWakeTransport: {
        deliver: (request) => {
          if (request.can_send && !request.can_send()) return { outcome: "failed", error: "not_admitted" };
          deliveries.push(request);
          return nextOutcome;
        }
      }
    });
    cleanup.push(() => service.close());

    const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
    service.saveRoomSet({ name: "ops", members: [{ canonical_path: workspace, room_id: roomId }] });

    // Register initial Claude keeper and designate both room and saved set.
    const initial = service.registerKeeper({
      alias: "flux-keeper",
      agent_id: agentId,
      endpoint: {
        transport: "claude_inbox",
        address: sock1,
        secret: "tok-1",
        harness_session_id: `harness:${sessionId}`,
        host_id: HOST,
        pid: pid1,
        process_started_at: start1
      }
    });
    expect(initial).toMatchObject({ alias: "flux-keeper", reachable: true });
    expect(initial.reattached).toBeUndefined();
    const inboxIdBefore = service.db.prepare<[string], { inbox_id: string }>(
      "SELECT inbox_id FROM keeper_inboxes WHERE alias = ?"
    ).get("flux-keeper")!.inbox_id;

    service.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "flux-keeper" });
    service.setSetKeeper({ set_name: "ops", agent_id: OPERATOR, alias: "flux-keeper" });

    // Start a server running a live worker that stays running across the keeper's restart.
    let workerPid = 9100;
    const adapter = new ScriptedAdapter("claude", () => ++workerPid);
    const sim = startSimulatedServer(dataDir, service, adapter);
    sim.store.addWorker(
      { worker_id: "w-live", harness: "claude", cwd: workspace, permissions: { harness: "claude", mode: "default" }, env: [] },
      OPERATOR,
      start1
    );
    await sim.server.tick();
    expect(sim.store.latestGeneration("w-live")?.state).toBe("idle");

    // Pre-restart deliveries: one queued + acked, one queued (unacked), one ambiguous (post-write).
    const b1 = service.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Pre-restart acked" });
    const b2 = service.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Pre-restart queued" });
    await service.flushWakes();
    expect(deliveries).toHaveLength(2);
    const firstToken = service.db.prepare<[], { token: string }>(
      "SELECT token FROM keeper_deliveries ORDER BY event_seq ASC LIMIT 1"
    ).get()!.token;
    service.acknowledgeNativeDelivery({
      agent_id: agentId,
      token: firstToken,
      harness_session_id: `harness:${sessionId}`,
      host_id: HOST
    });

    nextOutcome = { outcome: "ambiguous", error: "claude_inbox_write_failed", detail: "write:EPIPE" };
    service.withdrawBlocker({ room_id: roomId, agent_id: MEMBER, blocker_id: b1.blocker_id, reason: "Ambiguous post-write" });
    await service.flushWakes();
    expect(deliveries).toHaveLength(3);

    // One connect:* failure before keeper exits cleanly (e.g. socket closed before write).
    nextOutcome = { outcome: "failed", error: "claude_inbox_unreachable", detail: "connect:ENOENT" };
    service.withdrawBlocker({ room_id: roomId, agent_id: MEMBER, blocker_id: b2.blocker_id, reason: "Connect failed pre-write" });
    await service.flushWakes();
    expect(deliveries).toHaveLength(4);

    // Keeper harness dies; server remains up and running unchanged!
    livePids.delete(pid1);
    const staleIncarnation = service.listKeepers().find((entry) => entry.alias === "flux-keeper")!.incarnation;
    expect(service.getRoomKeeper(roomId)?.reachable).toBe(false);

    // During outage: one event attempts dispatch and fails keeper_process_unverified; one stays pending.
    nextOutcome = { outcome: "queued" };
    service.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Failed while keeper down" });
    await service.flushWakes();
    expect(deliveries).toHaveLength(4); // dispatchKeeperEvent failed before transport call
    service.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Pending while keeper down" });

    // Resumed Claude keeper starts with a new PID, socket, secret, and valid session file.
    livePids.set(pid2, {
      pid: pid2,
      ppid: 1,
      startTime: start2,
      command: "/Users/op/Library/Application Support/Claude/claude-code/2.1.335/b86f/claude.app/Contents/MacOS/claude --output-format stream-json"
    });
    writeClaudeSessionFile(claudeDir, pid2, {
      pid: pid2,
      sessionId,
      messagingSocketPath: sock2,
      startedAt: Date.parse(start2) + 1_200
    });

    const reattached = service.registerKeeper({
      alias: "flux-keeper",
      agent_id: agentId,
      endpoint: {
        transport: "claude_inbox",
        address: sock2,
        secret: "tok-2",
        harness_session_id: `harness:${sessionId}`,
        host_id: HOST,
        pid: pid2,
        process_started_at: start2
      }
    });
    expect(reattached).toEqual({
      alias: "flux-keeper",
      agent_id: agentId,
      transport: "claude_inbox",
      reachable: true,
      reattached: true
    });

    // Preserves inbox_id, room designation, and saved-set approval.
    const inboxRow = service.db.prepare<[string], { inbox_id: string; pid: number; address: string; secret: string }>(
      "SELECT inbox_id, pid, address, secret FROM keeper_inboxes WHERE alias = ?"
    ).get("flux-keeper")!;
    expect(inboxRow).toEqual({ inbox_id: inboxIdBefore, pid: pid2, address: sock2, secret: "tok-2" });
    expect(service.getRoomKeeper(roomId)).toMatchObject({ alias: "flux-keeper", reachable: true });
    expect(service.getSetKeeper("ops")).toMatchObject({ status: "approved", keeper: { alias: "flux-keeper", reachable: true } });

    // Stale incarnation captured before reattach is rejected as "replaced" and removes nothing.
    expect(service.unregisterStaleKeeper({ alias: "flux-keeper", incarnation: staleIncarnation, agent_id: OPERATOR })).toBe("replaced");
    expect(service.getRoomKeeper(roomId)?.alias).toBe("flux-keeper");

    // Flush delivers ONLY the 3 definitely-unsent rows to sock2/tok-2 (never replaying queued/acked/ambiguous).
    await service.flushWakes(undefined, agentId);
    const postReattach = deliveries.slice(4);
    expect(postReattach).toHaveLength(3);
    for (const req of postReattach) {
      expect(req).toMatchObject({ address: sock2, secret: "tok-2" });
    }
    const postText = postReattach.map((req) => req.text).join("\n");
    expect(postText).toContain("Connect failed pre-write");
    expect(postText).toContain("Failed while keeper down");
    expect(postText).toContain("Pending while keeper down");
    expect(postText).not.toContain("Pre-restart acked");
    expect(postText).not.toContain("Pre-restart queued");
    expect(postText).not.toContain("Ambiguous post-write");

    // Preserved delivery token can be acknowledged by the reattached session.
    const rearmedToken = service.db.prepare<[], { token: string }>(
      "SELECT token FROM keeper_deliveries ORDER BY event_seq DESC LIMIT 1"
    ).get()!.token;
    expect(service.acknowledgeNativeDelivery({
      agent_id: agentId,
      token: rearmedToken,
      harness_session_id: `harness:${sessionId}`,
      host_id: HOST
    }).status).toBe("acknowledged");

    // Server remained running unchanged throughout.
    expect(sim.store.latestGeneration("w-live")?.state).toBe("idle");
    expect(sim.store.latestGeneration("w-live")?.generation).toBe(1);
  });

  test("reattaches when both keeper harness and server restart, delivering held-worker notice and room blocker once", async () => {
    const dir = makeTempDir("tt-reattach-both-restart-");
    const dataDir = path.join(dir, "data");
    const workspace = path.join(dir, "repo");
    const claudeDir = path.join(dir, "claude-config");
    fs.mkdirSync(workspace, { recursive: true });

    const pid1 = 3001;
    const pid2 = 3002;
    const start1 = "2026-12-05T06:00:00.000Z";
    const start2 = "2026-12-05T06:05:00.000Z";
    const sock1 = path.join(dir, "3001.sock");
    const sock2 = path.join(dir, "3002.sock");
    const sessionId = "keeper-both-1";
    const agentId = "claude:keeper02";

    const livePids = new Map<number, ProcessInspection>([
      [pid1, { pid: pid1, ppid: 1, startTime: start1, command: "claude" }]
    ]);
    const deliveries: NativeWakeRequest[] = [];

    const openService = () => new TalkingStickService({
      dataDir,
      hostId: HOST,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = (proc.harness_process_started_at ?? proc.process_started_at)?.trim();
        const live = pid ? livePids.get(pid) : undefined;
        return live && live.startTime === started ? "alive" : "gone";
      },
      keeperSessionProof: createDefaultKeeperSessionProofVerifier({
        env: { CLAUDE_CONFIG_DIR: claudeDir },
        inspector: fakeInspector(livePids)
      }),
      nativeWakeTransport: {
        deliver: (request) => {
          if (request.can_send && !request.can_send()) return { outcome: "failed", error: "not_admitted" };
          deliveries.push(request);
          return { outcome: "queued" };
        }
      }
    });

    // Boot 1: register keeper, designate room, start server #1 with worker.
    const service1 = openService();
    const roomId = service1.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
    service1.registerKeeper({
      alias: "reboot-keeper",
      agent_id: agentId,
      endpoint: {
        transport: "claude_inbox",
        address: sock1,
        secret: "tok-1",
        harness_session_id: `harness:${sessionId}`,
        host_id: HOST,
        pid: pid1,
        process_started_at: start1
      }
    });
    service1.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "reboot-keeper" });

    let workerPid = 9200;
    const adapter1 = new ScriptedAdapter("claude", () => ++workerPid);
    const sim1 = startSimulatedServer(dataDir, service1, adapter1);
    sim1.store.addWorker(
      { worker_id: "w-reboot", harness: "claude", cwd: workspace, permissions: { harness: "claude", mode: "default" }, env: [] },
      OPERATOR,
      start1
    );
    await sim1.server.tick();
    expect(sim1.store.latestGeneration("w-reboot")?.state).toBe("idle");

    // Machine restart: BOTH server #1 and keeper harness go down.
    await sim1.stop();
    service1.close();
    livePids.delete(pid1);

    // Boot 2: fresh service + server #2 come up before keeper resumes; worker hits definite hold.
    const service2 = openService();
    cleanup.push(() => service2.close());
    const adapter2 = new ScriptedAdapter("claude", () => ++workerPid);
    adapter2.queue("w-reboot", { kind: "error", error: new AuthModeError("auth_required", "Sign in again.") });
    const sim2 = startSimulatedServer(dataDir, service2, adapter2);
    await sim2.server.tick();
    expect(sim2.store.worker("w-reboot")?.hold_reason).toBe("auth_required");
    await sim2.server.noticeHolds();
    expect(service2.getRoomKeeper(roomId)?.failed).toBe(1);
    expect(deliveries).toHaveLength(0);

    // A room blocker also opens while keeper is still down.
    service2.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Blocked after reboot" });
    await service2.flushWakes();
    expect(service2.getRoomKeeper(roomId)?.failed).toBe(2);

    // Resumed Claude keeper comes back and runs `tt keeper register reboot-keeper`.
    livePids.set(pid2, { pid: pid2, ppid: 1, startTime: start2, command: "claude" });
    writeClaudeSessionFile(claudeDir, pid2, {
      pid: pid2,
      sessionId,
      messagingSocketPath: sock2,
      startedAt: Date.parse(start2) + 500
    });

    const commands = new TalkingStickCommands(service2);
    const result = service2.registerKeeper({
      alias: "reboot-keeper",
      agent_id: agentId,
      endpoint: {
        transport: "claude_inbox",
        address: sock2,
        secret: "tok-2",
        harness_session_id: `harness:${sessionId}`,
        host_id: HOST,
        pid: pid2,
        process_started_at: start2
      }
    });
    expect(result.reattached).toBe(true);
    await commands.flushWakes(undefined, agentId);

    // Both the held-worker notice and the room blocker deliver once to sock2/tok-2.
    expect(deliveries).toHaveLength(2);
    for (const req of deliveries) expect(req).toMatchObject({ address: sock2, secret: "tok-2" });
    const joined = deliveries.map((req) => req.text).join("\n");
    expect(joined).toContain("w-reboot");
    expect(joined).toContain("auth_required");
    expect(joined).toContain("Blocked after reboot");

    // Subsequent server ticks and hold-notice passes do not replay the already-queued held-worker notice.
    await sim2.server.tick();
    await sim2.server.noticeHolds();
    expect(deliveries).toHaveLength(2);
  });

  test("fails closed when prior PID is alive or unknown, when allow_reattach is false, for different sessions, and for codex_queue", () => {
    const dir = makeTempDir("tt-reattach-fail-closed-");
    const claudeDir = path.join(dir, "claude-config");
    const pid1 = 5001;
    const pid2 = 5002;
    const start1 = "2026-12-05T07:00:00.000Z";
    const start2 = "2026-12-05T07:05:00.000Z";
    const sock1 = path.join(dir, "5001.sock");
    const sock2 = path.join(dir, "5002.sock");
    const liveness = new Map<number, "alive" | "gone" | "unknown">([
      [pid1, "alive"],
      [pid2, "alive"]
    ]);
    const inspections = new Map<number, ProcessInspection>([
      [pid1, { pid: pid1, ppid: 1, startTime: start1, command: "claude" }],
      [pid2, { pid: pid2, ppid: 1, startTime: start2, command: "claude" }]
    ]);
    writeClaudeSessionFile(claudeDir, pid2, {
      pid: pid2,
      sessionId: "claude-sess",
      messagingSocketPath: sock2,
      startedAt: Date.parse(start2)
    });

    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      hostId: HOST,
      processLivenessChecker: (proc) => liveness.get(proc.harness_pid ?? proc.pid ?? -1) ?? "gone",
      keeperSessionProof: createDefaultKeeperSessionProofVerifier({
        env: { CLAUDE_CONFIG_DIR: claudeDir },
        inspector: fakeInspector(inspections)
      })
    });
    cleanup.push(() => service.close());

    service.registerKeeper({
      alias: "claude-k",
      agent_id: "claude:abc12345",
      endpoint: {
        transport: "claude_inbox",
        address: sock1,
        secret: "s1",
        harness_session_id: "harness:claude-sess",
        host_id: HOST,
        pid: pid1,
        process_started_at: start1
      }
    });

    const candidate = {
      alias: "claude-k",
      agent_id: "claude:abc12345",
      endpoint: {
        transport: "claude_inbox" as const,
        address: sock2,
        secret: "s2",
        harness_session_id: "harness:claude-sess",
        host_id: HOST,
        pid: pid2,
        process_started_at: start2
      }
    };

    // Prior process still alive -> fail closed
    expect(() => service.registerKeeper(candidate)).toThrow("already registered");

    // Prior process liveness unknown -> fail closed
    liveness.set(pid1, "unknown");
    expect(() => service.registerKeeper(candidate)).toThrow("already registered");

    // Prior process gone, but explicit --agent override (allow_reattach: false) -> fail closed
    liveness.set(pid1, "gone");
    expect(() => service.registerKeeper({ ...candidate, allow_reattach: false })).toThrow("already registered");

    // Different session id -> fail closed
    expect(() => service.registerKeeper({
      ...candidate,
      endpoint: { ...candidate.endpoint, harness_session_id: "harness:other-sess" }
    })).toThrow("already registered");

    // codex_queue with identical host/agent/session and dead prior PID STILL fails closed
    liveness.set(6001, "alive");
    liveness.set(6002, "alive");
    const codexThread = "11111111-2222-3333-4444-555555555555";
    service.registerKeeper({
      alias: "codex-k",
      agent_id: "codex:abc12345",
      endpoint: {
        transport: "codex_queue",
        address: codexThread,
        secret: null,
        harness_session_id: `harness:${codexThread}`,
        host_id: HOST,
        pid: 6001,
        process_started_at: start1
      }
    });
    liveness.set(6001, "gone");
    expect(() => service.registerKeeper({
      alias: "codex-k",
      agent_id: "codex:abc12345",
      endpoint: {
        transport: "codex_queue",
        address: codexThread,
        secret: null,
        harness_session_id: `harness:${codexThread}`,
        host_id: HOST,
        pid: 6002,
        process_started_at: start2
      }
    })).toThrow("already registered");
  });

  test("handleKeeperCommand prints reattach message and flushes wakes without invoking approval prompt", async () => {
    const dir = makeTempDir("tt-reattach-cli-");
    const dataDir = path.join(dir, "data");
    const workspace = path.join(dir, "repo");
    fs.mkdirSync(workspace, { recursive: true });

    let flushedAgent: string | undefined;
    let promptCalled = false;
    const readOutput = captureStdout();

    const service = new TalkingStickService({ dataDir, hostId: HOST });
    cleanup.push(() => service.close());
    const commands = new TalkingStickCommands(service);
    commands.registerKeeper = () => ({
      alias: "cli-keeper",
      agent_id: "claude:cli01",
      transport: "claude_inbox",
      reachable: true,
      reattached: true
    });
    commands.flushWakes = async (_roomId?: string, agentId?: string) => {
      flushedAgent = agentId;
    };

    const runtime = { commands } as unknown as Runtime;
    await handleKeeperCommand(runtime, parseCommand(["keeper", "register", "cli-keeper"]), async () => {
      promptCalled = true;
      return "approved";
    });

    expect(promptCalled).toBe(false);
    expect(flushedAgent).toBe("claude:cli01");
    expect(readOutput().trim()).toBe("Reattached keeper inbox cli-keeper via claude_inbox.");
  });

  test("handleKeeperCommand passes allow_reattach: false on --agent and rejects instead of invoking approval prompt", async () => {
    const dir = makeTempDir("tt-reattach-cli-agent-override-");
    const dataDir = path.join(dir, "data");
    let seenAllowReattach: boolean | undefined;
    let promptCalled = false;

    const service = new TalkingStickService({ dataDir, hostId: HOST });
    cleanup.push(() => service.close());
    const commands = new TalkingStickCommands(service);
    commands.registerKeeper = (_identity, _alias, options) => {
      seenAllowReattach = options?.allow_reattach;
      throw new (class extends Error {
        readonly code = "keeper_alias_in_use";
      })("That alias is already registered to another session.");
    };

    const runtime = { commands } as unknown as Runtime;
    await expect(
      handleKeeperCommand(
        runtime,
        parseCommand(["keeper", "register", "cli-keeper", "--agent", "claude:override"]),
        async () => {
          promptCalled = true;
          return "approved";
        }
      )
    ).rejects.toThrow("already registered");

    expect(seenAllowReattach).toBe(false);
    expect(promptCalled).toBe(false);
  });
});

describe("Unreachable keeper visibility in CLI and chat UI", () => {
  const plain: ChatFormatContext = {
    self_agent_id: OPERATOR,
    name_of: (id) => id,
    color: false,
    show_turn_events: false,
    now: new Date("2026-12-05T08:00:00.000Z")
  };

  test("keeperListHint and renderKeeperPicker show reattach guidance for unreachable claude_inbox keepers", () => {
    const claudeEntry: KeeperListEntry = {
      alias: "overseer",
      incarnation: "inc-1",
      agent_id: "claude:b8cae4d2",
      harness: "claude",
      transport: "claude_inbox",
      reachable: false,
      last_acknowledged_at: null,
      rooms: [{ room_id: "r1", path: "/w/shrooms", name: "shrooms" }],
      sets: ["flux"]
    };
    const hint = keeperListHint([claudeEntry]);
    expect(hint).toContain("Unreachable: overseer.");
    expect(hint).toContain("Resume a claude_inbox session and run rooms keeper register <alias> to reattach in place");

    const picker = createKeeperPicker([claudeEntry], "overseer");
    const lines = renderKeeperPicker(picker, 12, 100, plain);
    expect(lines.join("\n")).toContain("overseer · current keeper · UNREACHABLE · claude");
    expect(lines.join("\n")).toContain("reattach: resume session and run rooms keeper register overseer");
  });

  test("setKeeperLabel, setKeeperLines, and chat /set panel surface unreachable set keeper with warning", () => {
    const state: SetKeeperState = {
      set_name: "flux",
      status: "approved",
      keeper: {
        alias: "flux-overseer",
        agent_id: "claude:dd6f66ae",
        transport: "claude_inbox",
        reachable: false,
        approved_at: "2026-12-05T06:00:00.000Z"
      },
      approved_paths: ["/w/shrooms"],
      new_paths: [],
      other_keeper_rooms: []
    };

    expect(setKeeperLabel(state)).toContain("Keeper: flux-overseer · UNREACHABLE");
    expect(setKeeperLabel(state, undefined, true)).toBe("Keeper: UNREACHABLE · flux-overseer");
    expect(setKeeperLines(state).join("\n")).toContain("reattach: resume the session and run rooms keeper register flux-overseer");

    const view: SetStatusView = {
      kind: "set_status",
      set: "flux",
      set_goals: [],
      keeper: state,
      rooms: [],
      workers_problem: null,
      summary: {
        rooms_total: 0,
        rooms_open: 0,
        agents_live: 0,
        workers: 0,
        workers_held: 0,
        open_set_goals: 0,
        open_goals: 0,
        open_blockers: 0
      }
    };
    const panel: SetPanel = { mode: "view", view, selected: 0, notice: null, picked: false };
    const rendered = renderSetPanel(panel, 10, 100, plain);
    expect(rendered[1]).toContain("UNREACHABLE");
    const colored = renderSetPanel(panel, 10, 100, { ...plain, color: true, color_mode: "256" });
    // Styled with warn color when unreachable
    expect(colored[1]).toContain("\u001b[");
    expect(colored[1]).not.toEqual(rendered[1]);
  });

  test("tt keeper show prints reattach guidance for unreachable claude_inbox and stale guidance for codex_queue", async () => {
    const dir = makeTempDir("tt-keeper-show-ui-");
    const dataDir = path.join(dir, "data");
    const workspace = path.join(dir, "repo");
    fs.mkdirSync(workspace, { recursive: true });
    let alive = true;
    const service = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processLivenessChecker: () => (alive ? "alive" : "gone")
    });
    cleanup.push(() => service.close());
    const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
    service.registerKeeper({
      alias: "c-keeper",
      agent_id: "claude:1111",
      endpoint: {
        transport: "claude_inbox",
        address: path.join(dir, "c.sock"),
        secret: "s",
        harness_session_id: "harness:c1",
        host_id: HOST,
        pid: 7001,
        process_started_at: "2026-12-05T07:00:00.000Z"
      }
    });
    service.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "c-keeper" });
    alive = false;

    const readOut = captureStdout();

    const runtime = { commands: new TalkingStickCommands(service) } as unknown as Runtime;
    await handleKeeperCommand(runtime, parseCommand(["keeper", "show", "--in", roomId]));
    expect(readOut()).toContain("process unverified");
    expect(readOut()).toContain("reattach: resume the session and run rooms keeper register c-keeper");
  });
});
