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
import {
  createDefaultKeeperAnchorAncestryChecker,
  createDefaultKeeperProofRootCapturer,
  createDefaultKeeperSessionProofVerifier,
  type KeeperAnchorAncestryInput
} from "../src/keeper-session-proof.js";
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
      claudeConfigDir: claudeDir,
      env: {},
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
        claudeConfigDir: claudeDir,
        env: {},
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

  test("anchors proof lookup to registered proof_root or OS passwd home and rejects caller CLAUDE_CONFIG_DIR and HOME spoofing", () => {
    const dir = makeTempDir("tt-proof-anchor-");
    const passwdHome = path.join(dir, "real-home");
    const realDefaultClaude = path.join(passwdHome, ".claude");
    const customProfile = path.join(dir, "custom-profile");
    const spoofDir = path.join(dir, "spoof-claude");
    const spoofHome = path.join(dir, "spoof-home");
    const spoofHomeClaude = path.join(spoofHome, ".claude");
    fs.mkdirSync(realDefaultClaude, { recursive: true });
    fs.mkdirSync(customProfile, { recursive: true });
    fs.mkdirSync(spoofDir, { recursive: true });
    fs.mkdirSync(spoofHomeClaude, { recursive: true });

    const pid1 = 4501;
    const pid2 = 4502;
    const start1 = "2026-12-05T05:50:00.000Z";
    const start2 = "2026-12-05T05:55:00.000Z";
    const sock1 = path.join(dir, "4501.sock");
    const sock2 = path.join(dir, "4502.sock");
    const sessionId = "anchored-session-1";
    const inspections = new Map<number, ProcessInspection>([
      [pid1, { pid: pid1, ppid: 1, startTime: start1, command: "claude" }],
      [pid2, { pid: pid2, ppid: 1, startTime: start2, command: "claude" }]
    ]);
    const inspector = fakeInspector(inspections);

    // Put valid forged session file in BOTH spoofDir and spoofHome/.claude.
    writeClaudeSessionFile(spoofDir, pid2, { pid: pid2, sessionId, messagingSocketPath: sock2, startedAt: Date.parse(start2) });
    writeClaudeSessionFile(spoofHomeClaude, pid2, { pid: pid2, sessionId, messagingSocketPath: sock2, startedAt: Date.parse(start2) });

    const reattachInput = {
      transport: "claude_inbox" as const,
      harness_session_id: `harness:${sessionId}`,
      host_id: HOST,
      pid: pid2,
      process_started_at: start2,
      address: sock2
    };

    // Legacy row (expected_proof_root: null): caller-supplied CLAUDE_CONFIG_DIR fails closed!
    expect(createDefaultKeeperSessionProofVerifier({
      env: { CLAUDE_CONFIG_DIR: spoofDir, HOME: passwdHome },
      passwdHomeDir: passwdHome,
      inspector
    })({ ...reattachInput, expected_proof_root: null })).toBe(false);

    // Legacy row (expected_proof_root: null): caller-supplied spoofed HOME fails closed!
    expect(createDefaultKeeperSessionProofVerifier({
      env: { HOME: spoofHome },
      passwdHomeDir: passwdHome,
      inspector
    })({ ...reattachInput, expected_proof_root: null })).toBe(false);

    // Legacy row (expected_proof_root: null): OS passwd home/.claude with matching HOME passes once real file exists!
    writeClaudeSessionFile(realDefaultClaude, pid2, { pid: pid2, sessionId, messagingSocketPath: sock2, startedAt: Date.parse(start2) });
    expect(createDefaultKeeperSessionProofVerifier({
      env: { HOME: passwdHome },
      passwdHomeDir: passwdHome,
      inspector
    })({ ...reattachInput, expected_proof_root: null })).toBe(true);

    // Registered custom profile: captureProofRoot records customProfile, then reattach rejects spoofDir
    // and succeeds only when anchored proof matches customProfile.
    writeClaudeSessionFile(customProfile, pid1, { pid: pid1, sessionId, messagingSocketPath: sock1, startedAt: Date.parse(start1) });
    const capturedRoot = createDefaultKeeperProofRootCapturer({
      env: { CLAUDE_CONFIG_DIR: customProfile, HOME: passwdHome },
      passwdHomeDir: passwdHome,
      inspector
    })({
      transport: "claude_inbox",
      harness_session_id: `harness:${sessionId}`,
      host_id: HOST,
      pid: pid1,
      process_started_at: start1,
      address: sock1
    });
    expect(capturedRoot).toBe(customProfile);

    // Caller tries to reattach pointing CLAUDE_CONFIG_DIR at spoofDir -> rejected!
    expect(createDefaultKeeperSessionProofVerifier({
      env: { CLAUDE_CONFIG_DIR: spoofDir, HOME: passwdHome },
      passwdHomeDir: passwdHome,
      inspector
    })({ ...reattachInput, expected_proof_root: capturedRoot })).toBe(false);

    // Caller unsets CLAUDE_CONFIG_DIR: verifier still looks ONLY in capturedRoot (not realDefaultClaude) -> rejected until file is in customProfile!
    expect(createDefaultKeeperSessionProofVerifier({
      env: { HOME: passwdHome },
      passwdHomeDir: passwdHome,
      inspector
    })({ ...reattachInput, expected_proof_root: capturedRoot })).toBe(false);

    // Once resumed Claude writes pid2.json into the anchored customProfile -> passes!
    writeClaudeSessionFile(customProfile, pid2, { pid: pid2, sessionId, messagingSocketPath: sock2, startedAt: Date.parse(start2) });
    expect(createDefaultKeeperSessionProofVerifier({
      env: { CLAUDE_CONFIG_DIR: customProfile, HOME: passwdHome },
      passwdHomeDir: passwdHome,
      inspector
    })({ ...reattachInput, expected_proof_root: capturedRoot })).toBe(true);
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
        claudeConfigDir: claudeDir,
        env: {},
        inspector: fakeInspector(livePids)
      }),
      keeperProofRootCapturer: createDefaultKeeperProofRootCapturer({
        claudeConfigDir: claudeDir,
        env: {},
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

    // Register initial Claude keeper (with session file so proof_root is anchored) and designate both room and saved set.
    writeClaudeSessionFile(claudeDir, pid1, {
      pid: pid1,
      sessionId,
      messagingSocketPath: sock1,
      startedAt: Date.parse(start1) + 500
    });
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

    // Preserves inbox_id, proof_root, room designation, and saved-set approval.
    const inboxRow = service.db.prepare<[string], { inbox_id: string; pid: number; address: string; secret: string; proof_root: string | null }>(
      "SELECT inbox_id, pid, address, secret, proof_root FROM keeper_inboxes WHERE alias = ?"
    ).get("flux-keeper")!;
    expect(inboxRow).toEqual({ inbox_id: inboxIdBefore, pid: pid2, address: sock2, secret: "tok-2", proof_root: claudeDir });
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
        claudeConfigDir: claudeDir,
        env: {},
        inspector: fakeInspector(livePids)
      }),
      keeperProofRootCapturer: createDefaultKeeperProofRootCapturer({
        claudeConfigDir: claudeDir,
        env: {},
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

  test("a post-boot digest produced while the keeper is down arrives once when it reattaches in place", async () => {
    const dir = makeTempDir("tt-reattach-digest-");
    const dataDir = path.join(dir, "data");
    const workspace = path.join(dir, "repo");
    const claudeDir = path.join(dir, "claude-config");
    fs.mkdirSync(workspace, { recursive: true });
    const [pid1, pid2] = [3101, 3102];
    const [start1, start2] = ["2026-12-05T08:00:00.000Z", "2026-12-05T08:05:00.000Z"];
    const [sock1, sock2] = [path.join(dir, "3101.sock"), path.join(dir, "3102.sock")];
    const sessionId = "keeper-digest-1";
    const agentId = "claude:keeper03";
    const livePids = new Map<number, ProcessInspection>([[pid1, { pid: pid1, ppid: 1, startTime: start1, command: "claude" }]]);
    const deliveries: NativeWakeRequest[] = [];
    const service = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = (proc.harness_process_started_at ?? proc.process_started_at)?.trim();
        const live = pid ? livePids.get(pid) : undefined;
        return live && live.startTime === started ? "alive" : "gone";
      },
      keeperSessionProof: createDefaultKeeperSessionProofVerifier({ claudeConfigDir: claudeDir, env: {}, inspector: fakeInspector(livePids) }),
      keeperProofRootCapturer: createDefaultKeeperProofRootCapturer({ claudeConfigDir: claudeDir, env: {}, inspector: fakeInspector(livePids) }),
      nativeWakeTransport: { deliver: (request) => {
        if (request.can_send && !request.can_send()) return { outcome: "failed", error: "not_admitted" };
        deliveries.push(request);
        return { outcome: "queued" };
      } }
    });
    cleanup.push(() => service.close());
    const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
    const endpoint = (address: string, secret: string, pid: number, started: string) => ({ transport: "claude_inbox" as const,
      address, secret, harness_session_id: `harness:${sessionId}`, host_id: HOST, pid, process_started_at: started });
    service.registerKeeper({ alias: "digest-keeper", agent_id: agentId, endpoint: endpoint(sock1, "tok-1", pid1, start1) });
    service.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "digest-keeper" });

    // Two workers held from before the restart; the keeper's process is gone.
    const pre = new ServerStore(serverDatabasePath(dataDir));
    for (const id of ["w-a", "w-b"]) {
      pre.addWorker({ worker_id: id, harness: "claude", cwd: workspace, permissions: { harness: "claude", mode: "default" }, env: [] },
        OPERATOR, start1);
      pre.hold(id, id === "w-a" ? "auth_required" : "resume_failed", start1);
    }
    pre.close();
    livePids.delete(pid1);

    let workerPid = 9300;
    const sim = startSimulatedServer(dataDir, service, new ScriptedAdapter("claude", () => ++workerPid), { bootDigest: true });
    await sim.server.tick();
    expect(await sim.server.noticeHolds()).toBe(2);
    expect(deliveries).toHaveLength(0);
    expect(service.db.prepare("SELECT status, error FROM keeper_deliveries").all())
      .toEqual([{ status: "failed", error: "keeper_process_unverified" }]);

    // The resumed keeper registers again and is reattached in place.
    livePids.set(pid2, { pid: pid2, ppid: 1, startTime: start2, command: "claude" });
    writeClaudeSessionFile(claudeDir, pid2, { pid: pid2, sessionId, messagingSocketPath: sock2, startedAt: Date.parse(start2) + 500 });
    const result = service.registerKeeper({ alias: "digest-keeper", agent_id: agentId, endpoint: endpoint(sock2, "tok-2", pid2, start2) });
    expect(result.reattached).toBe(true);
    await new TalkingStickCommands(service).flushWakes(undefined, agentId);

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ address: sock2, secret: "tok-2" });
    expect(deliveries[0].text).toContain("- w-a in ");
    expect(deliveries[0].text).toContain("- w-b in ");
    expect(deliveries[0].text).toContain("tt server restart w-b --fresh");
    expect(deliveries[0].text.split("\n")[0]).toMatch(/^\[talking-stick\] held workers across your rooms · server summary · ack: tt ack \S+$/);
    // The summary is its own delivery, acknowledged once like any other.
    const token = /ack: tt ack (\S+)/.exec(deliveries[0].text)![1];
    const ack = () => service.acknowledgeNativeDelivery({ agent_id: agentId, token, harness_session_id: `harness:${sessionId}`, host_id: HOST });
    expect(ack()).toMatchObject({ status: "acknowledged" });
    expect(ack()).toMatchObject({ status: "already_acknowledged" });
    expect(service.db.prepare<[], { event_seq: number }>("SELECT event_seq FROM keeper_deliveries").get()!.event_seq).toBeLessThan(0);

    for (let index = 0; index < 3; index++) {
      await sim.server.tick();
      await sim.server.noticeHolds();
    }
    expect(deliveries).toHaveLength(1);
  });

  /**
   * A reattachable Claude keeper ("first") for rooms r1 and r2 and a Codex
   * keeper ("second"), over one service; servers are started and stopped by
   * hand, so each start is a new server startup.
   */
  function summaryFixture(prefix: string) {
    const dir = makeTempDir(prefix);
    const dataDir = path.join(dir, "data");
    const claudeDir = path.join(dir, "claude-config");
    const r1Dir = path.join(dir, "r1");
    const r2Dir = path.join(dir, "r2");
    fs.mkdirSync(r1Dir, { recursive: true });
    fs.mkdirSync(r2Dir, { recursive: true });
    const [pid1, pid2, codexPid] = [3201, 3202, 3203];
    const [start1, start2] = ["2026-12-05T09:00:00.000Z", "2026-12-05T09:05:00.000Z"];
    const [sock1, sock2] = [path.join(dir, "3201.sock"), path.join(dir, "3202.sock")];
    const sessionId = "keeper-summary-1";
    const agentId = "claude:keeper04";
    const livePids = new Map<number, ProcessInspection>([
      [pid1, { pid: pid1, ppid: 1, startTime: start1, command: "claude" }],
      [codexPid, { pid: codexPid, ppid: 1, startTime: start1, command: "codex" }]
    ]);
    const deliveries: NativeWakeRequest[] = [];
    const beforeSend: Array<() => void | Promise<void>> = [];
    const whileWriting: Array<() => void | Promise<void>> = [];
    const outcomes: NativeWakeResult[] = [];
    const service = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = (proc.harness_process_started_at ?? proc.process_started_at)?.trim();
        const live = pid ? livePids.get(pid) : undefined;
        return live && live.startTime === started ? "alive" : "gone";
      },
      keeperSessionProof: createDefaultKeeperSessionProofVerifier({ claudeConfigDir: claudeDir, env: {}, inspector: fakeInspector(livePids) }),
      keeperProofRootCapturer: createDefaultKeeperProofRootCapturer({ claudeConfigDir: claudeDir, env: {}, inspector: fakeInspector(livePids) }),
      nativeWakeTransport: { deliver: async (request) => {
        // A test can act between the claim and the pre-write check, as another process would.
        const hook = beforeSend.shift();
        if (hook) await hook();
        if (request.can_send && !request.can_send()) return { outcome: "failed", error: "not_admitted" };
        if (request.on_queue && !request.on_queue()) return { outcome: "failed", error: "not_admitted" };
        // Past the pre-write check: the bytes are on their way, whatever happens next.
        const writing = whileWriting.shift();
        if (writing) await writing();
        deliveries.push(request);
        return outcomes.shift() ?? { outcome: "queued" };
      } }
    });
    cleanup.push(() => service.close());
    const r1 = service.joinPath({ agent_id: MEMBER, context_path: r1Dir }).room_id;
    const r2 = service.joinPath({ agent_id: MEMBER, context_path: r2Dir }).room_id;
    const claudeEndpoint = (address: string, secret: string, pid: number, started: string) => ({ transport: "claude_inbox" as const,
      address, secret, harness_session_id: `harness:${sessionId}`, host_id: HOST, pid, process_started_at: started });
    service.registerKeeper({ alias: "first", agent_id: agentId, endpoint: claudeEndpoint(sock1, "tok-1", pid1, start1) });
    service.registerKeeper({ alias: "second", agent_id: "codex:second", endpoint: { transport: "codex_queue", address: "second",
      secret: null, harness_session_id: "harness:second", host_id: HOST, pid: codexPid, process_started_at: start1 } });
    for (const room of [r1, r2]) service.setRoomKeeper({ room_id: room, agent_id: OPERATOR, alias: "first" });
    const store = new ServerStore(serverDatabasePath(dataDir));
    cleanup.push(() => store.close());
    const held = (id: string, cwd: string, reason: "auth_required" | "crash_loop") => {
      store.addWorker({ worker_id: id, harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, start1);
      store.hold(id, reason, start1);
    };
    let workerPid = 9400;
    let running: { server: Server; store: ServerStore; stop: () => Promise<void> } | null = null;
    const boot = async (bootDigest = true) => {
      await running?.stop();
      running = startSimulatedServer(dataDir, service, new ScriptedAdapter("claude", () => ++workerPid), { bootDigest });
      await running.server.tick();
      return running.server;
    };
    const keeperDown = () => livePids.delete(pid1);
    const keeperUp = () => livePids.set(pid1, { pid: pid1, ppid: 1, startTime: start1, command: "claude" });
    const reattach = async () => {
      livePids.set(pid2, { pid: pid2, ppid: 1, startTime: start2, command: "claude" });
      writeClaudeSessionFile(claudeDir, pid2, { pid: pid2, sessionId, messagingSocketPath: sock2, startedAt: Date.parse(start2) + 500 });
      expect(service.registerKeeper({ alias: "first", agent_id: agentId, endpoint: claudeEndpoint(sock2, "tok-2", pid2, start2) }).reattached)
        .toBe(true);
      await new TalkingStickCommands(service).flushWakes(undefined, agentId);
    };
    // Another session approved for alias "first": the same inbox, a new Codex incarnation at address "third".
    const takeover = () => {
      livePids.set(3204, { pid: 3204, ppid: 1, startTime: start1, command: "codex" });
      return service.prepareKeeperTakeover({ alias: "first", agent_id: "codex:third", endpoint: { transport: "codex_queue",
        address: "third", secret: null, harness_session_id: "harness:third", host_id: HOST, pid: 3204, process_started_at: start1 } })
        .commit();
    };
    const to = (address: string) => deliveries.filter((request) => request.address === address).map((request) => request.text);
    const toFirst = () => [...to(sock1), ...to(sock2)];
    const summary = () => service.db.prepare<[], { event_seq: number; token: string; digest_boot: string; status: string;
      error: string | null }>("SELECT event_seq, token, digest_boot, status, error FROM keeper_deliveries WHERE digest_body IS NOT NULL ORDER BY event_seq")
      .all()[0];
    const deleteRoom = (room: string) => (service as unknown as { writeTransaction<T>(fn: () => T): T; deleteRoom(id: string): void })
      .writeTransaction(() => (service as unknown as { deleteRoom(id: string): void }).deleteRoom(room));
    const ack = (token: string) => service.acknowledgeNativeDelivery({ agent_id: agentId, token,
      harness_session_id: `harness:${sessionId}`, host_id: HOST });
    /** Ordinary keeper deliveries: a room event's own delivery, never a summary. */
    const ordinary = () => service.db.prepare("SELECT * FROM keeper_deliveries WHERE digest_body IS NULL").all();
    return { service, store, r1, r2, r1Dir, r2Dir, held, boot, keeperDown, keeperUp, reattach, deliveries, toFirst, beforeSend,
      whileWriting, outcomes, ack, ordinary, summary, deleteRoom, takeover, toSecond: () => to("second"), toThird: () => to("third"),
      current: () => running! };
  }

  test("a newer startup retires an earlier summary that never left: only the current one is delivered, once", async () => {
    const f = summaryFixture("tt-summary-retire-");
    // Startup 0: two holds, keeper reachable; its summary is delivered and acknowledged.
    f.held("w0a", f.r1Dir, "crash_loop");
    f.held("w0b", f.r2Dir, "crash_loop");
    let server = await f.boot(false);
    await f.boot();
    server = f.current().server;
    expect(await server.noticeHolds()).toBe(2);
    expect(f.toFirst()).toHaveLength(1);
    f.service.db.prepare("UPDATE keeper_deliveries SET acknowledged_at = 'acked' WHERE digest_body IS NOT NULL").run();
    const sent = f.service.db.prepare("SELECT * FROM keeper_deliveries WHERE acknowledged_at IS NOT NULL").all();
    const rows = () => f.service.db.prepare<[], { event_seq: number; token: string; digest_boot: string; status: string; error: string | null }>(
      "SELECT event_seq, token, digest_boot, status, error FROM keeper_deliveries WHERE digest_body IS NOT NULL ORDER BY event_seq").all();

    // Startup A: keeper unreachable, two fresh holds; A's summary is recorded unsent.
    f.keeperDown();
    f.held("wa1", f.r1Dir, "auth_required");
    f.held("wa2", f.r2Dir, "auth_required");
    server = await f.boot();
    expect(await server.noticeHolds()).toBe(4);
    const summaryA = rows()[0];
    expect(summaryA).toMatchObject({ status: "failed", error: "keeper_process_unverified" });

    // Startup B, still unreachable: A's summary is retired before anything else runs.
    server = await f.boot();
    expect(rows().find((row) => row.event_seq === summaryA.event_seq)).toMatchObject({ status: "failed", error: "superseded" });
    expect(await server.noticeHolds()).toBe(4);
    // Its coverage record is kept unchanged; it is unsendable because its startup is not the current one.
    expect(f.service.db.prepare("SELECT COUNT(*) AS n FROM keeper_digest_rooms WHERE event_seq = ?").get(summaryA.event_seq))
      .toEqual({ n: 2 });
    const summaryB = rows()[0];
    expect(summaryB.digest_boot).not.toBe(summaryA.digest_boot);
    // Neither timed retry path can bring A back, however long ago it was tried.
    f.service.db.prepare("UPDATE keeper_deliveries SET attempted_at = '2000-01-01T00:00:00.000Z' WHERE acknowledged_at IS NULL").run();
    expect(f.service.rearmHoldDigests(summaryA.digest_boot)).toBe(0);
    expect(f.service.rearmWorkerHoldDelivery({ worker_id: "wa1", generation: 0, hold_reason: "auth_required" })).toBe(false);

    await f.reattach();
    for (let index = 0; index < 3; index++) {
      await server.tick();
      await server.noticeHolds();
    }
    const delivered = f.toFirst().slice(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(`ack: tt ack ${summaryB.token}`);
    expect(delivered[0]).not.toContain(summaryA.token);
    expect(rows().find((row) => row.event_seq === summaryA.event_seq)).toMatchObject({ status: "failed", error: "superseded" });
    expect(f.service.db.prepare("SELECT * FROM keeper_deliveries WHERE acknowledged_at IS NOT NULL").all()).toEqual(sent);
  });

  test("both retry paths in one startup send a summary once", async () => {
    const f = summaryFixture("tt-summary-once-");
    f.held("w1", f.r1Dir, "crash_loop");
    f.held("w2", f.r2Dir, "crash_loop");
    f.keeperDown();
    const server = await f.boot();
    expect(await server.noticeHolds()).toBe(2);
    f.service.db.prepare("UPDATE keeper_deliveries SET attempted_at = '2000-01-01T00:00:00.000Z'").run();
    await f.reattach();
    // The timed retry and a second re-arm after the reattach both run; nothing is sent twice.
    await server.noticeHolds();
    f.service.db.prepare("UPDATE keeper_deliveries SET attempted_at = '2000-01-01T00:00:00.000Z'").run();
    await server.noticeHolds();
    expect(f.toFirst()).toHaveLength(1);
  });

  test.each([
    ["reassigned", "both holds fresh"],
    ["cleared", "both holds fresh"],
    ["deleted", "both holds fresh"],
    ["reassigned", "r2 announced before the restart"],
    ["deleted", "r2 announced before the restart"],
    ["reassigned", "both announced before the restart"]
  ] as const)("a summary whose second room is %s before delivery never names it to the first keeper (%s)", async (change, history) => {
    const f = summaryFixture("tt-summary-scope-");
    if (history !== "both holds fresh") {
      // The first server announces these one by one while the keeper is reachable.
      f.held("w2", f.r2Dir, "crash_loop");
      if (history === "both announced before the restart") f.held("w1", f.r1Dir, "crash_loop");
      const first = await f.boot(false);
      expect(await first.noticeHolds()).toBe(history === "both announced before the restart" ? 2 : 1);
      f.deliveries.length = 0;
    }
    if (history !== "both announced before the restart") f.held("w1", f.r1Dir, "crash_loop");
    if (history === "both holds fresh") f.held("w2", f.r2Dir, "crash_loop");
    f.keeperDown();
    const server = await f.boot();
    expect(await server.noticeHolds()).toBe(2);
    const covered = f.service.db.prepare<[], { room_id: string }>("SELECT room_id FROM keeper_digest_rooms").all()
      .map((row) => row.room_id);
    expect(covered.sort()).toEqual([f.r1, f.r2].sort());
    const linesBefore = (room: string) => f.service.db.prepare<[string], { n: number }>(
      "SELECT COUNT(*) AS n FROM room_events WHERE room_id = ? AND event_type = 'worker_held'").get(room)!.n;
    const r1Lines = linesBefore(f.r1);

    if (change === "deleted") f.deleteRoom(f.r2);
    else f.service.setRoomKeeper({ room_id: f.r2, agent_id: OPERATOR, alias: change === "reassigned" ? "second" : null });
    for (let index = 0; index < 2; index++) {
      await server.tick();
      await server.noticeHolds();
    }
    await f.reattach();
    for (let index = 0; index < 3; index++) {
      await server.tick();
      await server.noticeHolds();
    }
    const first = f.toFirst();
    for (const text of first) {
      expect(text).not.toMatch(/\bw2\b/);
      expect(text).not.toContain(f.r2Dir);
    }
    // A hold that was new at this startup reaches each room's current keeper once, as an ordinary notice;
    // a hold announced before the restart is not announced again.
    const w1Fresh = history !== "both announced before the restart";
    const w2Fresh = history === "both holds fresh";
    expect(first).toHaveLength(w1Fresh ? 1 : 0);
    if (w1Fresh) expect(first[0]).toContain("Server worker w1 is held (crash_loop, never started)");
    const second = f.toSecond();
    if (change === "reassigned" && w2Fresh) {
      expect(second).toHaveLength(1);
      expect(second[0]).toContain("Server worker w2 is held (crash_loop, never started)");
      expect(second[0]).not.toMatch(/\bw1\b/);
    } else {
      expect(second).toEqual([]);
    }
    // No room got a second line for the same hold.
    expect(linesBefore(f.r1)).toBe(r1Lines);
    if (change !== "deleted") expect(linesBefore(f.r2)).toBe(1);
    expect(f.summary()).toMatchObject({ status: "failed", error: "digest_invalid" });
  });

  describe("deleting a covered room never queues a second notice for a summary that left, may have left, or is not current", () => {
    /** Two fresh holds, w1 in r1 (the anchor) and w2 in r2, in one summary for the first keeper. */
    async function twoRoomSummary(prefix: string, keeperUp = true) {
      const f = summaryFixture(prefix);
      f.held("w1", f.r1Dir, "crash_loop");
      f.held("w2", f.r2Dir, "crash_loop");
      if (!keeperUp) f.keeperDown();
      const server = await f.boot();
      return { f, server };
    }
    const settleAll = async (f: ReturnType<typeof summaryFixture>, server: Server) => {
      for (let index = 0; index < 3; index++) {
        await server.tick();
        await server.noticeHolds();
      }
      await new TalkingStickCommands(f.service).flushWakes();
    };
    const sentRows = (f: ReturnType<typeof summaryFixture>) =>
      f.service.db.prepare("SELECT * FROM keeper_deliveries WHERE digest_body IS NOT NULL AND status IN ('queued', 'woken', 'ambiguous') ORDER BY event_seq").all();

    test.each([["acknowledged", true], ["queued", false]] as const)("a summary delivered and %s", async (_label, acknowledge) => {
      const { f, server } = await twoRoomSummary("tt-summary-del-sent-");
      expect(await server.noticeHolds()).toBe(2);
      expect(f.toFirst()).toHaveLength(1);
      if (acknowledge) expect(f.ack(f.summary().token)).toMatchObject({ status: "acknowledged" });
      const before = sentRows(f);
      expect(before).toHaveLength(1);
      f.deleteRoom(f.r2);
      await settleAll(f, server);
      expect(f.ordinary()).toEqual([]);
      expect(sentRows(f)).toEqual(before);
      expect(f.toFirst()).toHaveLength(1);
    });

    test.each(["sent", "uncertain", "not written"] as const)("a summary being sent when the room is deleted, then %s", async (ending) => {
      const { f, server } = await twoRoomSummary("tt-summary-del-flight-");
      let ordinaryAtDeletion: unknown[] | null = null;
      const deleteNow = () => {
        expect(f.summary().status).toBe("dispatching");
        f.deleteRoom(f.r2);
        ordinaryAtDeletion = f.ordinary();
      };
      if (ending === "not written") f.beforeSend.push(deleteNow);
      else {
        f.whileWriting.push(deleteNow);
        if (ending === "uncertain") f.outcomes.push({ outcome: "ambiguous" });
      }
      expect(await server.noticeHolds()).toBe(2);
      // The room deletion itself never releases a summary that is being sent.
      expect(ordinaryAtDeletion).toEqual([]);
      const settled = f.summary();
      expect(settled.status).toBe(ending === "sent" ? "queued" : ending === "uncertain" ? "ambiguous" : "failed");
      const before = sentRows(f);
      await settleAll(f, server);
      expect(sentRows(f)).toEqual(before);
      if (ending === "not written") {
        // Only a summary that definitely never left is voided, by the sweep, and w1's new hold goes out once on its own.
        expect(f.summary()).toMatchObject({ status: "failed", error: "digest_invalid" });
        expect(f.ordinary()).toHaveLength(1);
        expect(f.toFirst()).toHaveLength(1);
        expect(f.toFirst()[0]).toContain("Server worker w1 is held (crash_loop, never started)");
        expect(f.toFirst()[0]).not.toMatch(/\bw2\b/);
        expect(f.toFirst()[0]).not.toContain(f.r2Dir);
      } else {
        expect(f.ordinary()).toEqual([]);
        expect(f.toFirst()).toHaveLength(1);
      }
    });

    type Change = "deleted" | "reassigned" | "cleared";
    const changeSecondRoom = (f: ReturnType<typeof summaryFixture>, change: Change) => {
      if (change === "deleted") f.deleteRoom(f.r2);
      else f.service.setRoomKeeper({ room_id: f.r2, agent_id: OPERATOR, alias: change === "reassigned" ? "second" : null });
    };
    const summaryRow = (f: ReturnType<typeof summaryFixture>) =>
      f.service.db.prepare("SELECT * FROM keeper_deliveries WHERE digest_body IS NOT NULL ORDER BY event_seq").all();

    test.each((["sent", "uncertain", "not written"] as const).flatMap((ending) =>
      (["deleted", "reassigned", "cleared"] as const).map((change) => [ending, change] as const)))(
      "a keeper takeover while a summary is being sent (%s) keeps its holds unreleased when the second room is then %s",
      async (ending, change) => {
        const { f, server } = await twoRoomSummary("tt-summary-takeover-flight-");
        const takeNow = () => {
          expect(f.summary().status).toBe("dispatching");
          f.takeover();
        };
        // "not written": the takeover lands after the claim but before the pre-write check, so no byte goes out.
        if (ending === "not written") f.beforeSend.push(takeNow);
        else {
          f.whileWriting.push(takeNow);
          if (ending === "uncertain") f.outcomes.push({ outcome: "ambiguous" });
        }
        expect(await server.noticeHolds()).toBe(2);
        expect(f.toFirst()).toHaveLength(ending === "not written" ? 0 : 1);
        // The takeover's failure stands; the transport's own result never overwrites it.
        expect(f.summary()).toMatchObject({ status: "failed", error: "keeper_changed_in_flight" });
        const settled = summaryRow(f);

        changeSecondRoom(f, change);
        await settleAll(f, server);
        // Neither timed retry path brings it back, however long ago it was tried.
        f.service.db.prepare("UPDATE keeper_deliveries SET attempted_at = '2000-01-01T00:00:00.000Z' WHERE digest_body IS NOT NULL").run();
        expect(f.service.rearmHoldDigests(f.summary().digest_boot)).toBe(0);
        expect(f.service.rearmWorkerHoldDelivery({ worker_id: "w1", generation: 0, hold_reason: "crash_loop" })).toBe(false);
        f.service.db.prepare("UPDATE keeper_deliveries SET attempted_at = ? WHERE digest_body IS NOT NULL")
          .run((settled[0] as { attempted_at: string | null }).attempted_at);
        await settleAll(f, server);

        expect(f.ordinary()).toEqual([]);
        expect(summaryRow(f)).toEqual(settled);
        expect(f.toFirst()).toHaveLength(ending === "not written" ? 0 : 1);
        expect(f.toThird()).toEqual([]);
        expect(f.toSecond()).toEqual([]);
      });

    test.each(["deleted", "reassigned", "cleared"] as const)(
      "a keeper takeover while a summary is still pending, then the second room is %s: its new holds go out once as ordinary notices",
      async (change) => {
        const { f, server } = await twoRoomSummary("tt-summary-takeover-pending-", false);
        expect(await server.noticeHolds()).toBe(2);
        expect(f.summary()).toMatchObject({ status: "failed", error: "keeper_process_unverified" });
        // The timed retry re-arms it; the keeper is still down, so it waits in the queue, never dispatched.
        f.service.db.prepare("UPDATE keeper_deliveries SET attempted_at = '2000-01-01T00:00:00.000Z' WHERE digest_body IS NOT NULL").run();
        expect(f.service.rearmHoldDigests(f.summary().digest_boot)).toBe(1);
        expect(f.summary()).toMatchObject({ status: "pending", error: null });
        f.takeover();
        expect(f.summary()).toMatchObject({ status: "failed", error: "keeper_changed" });

        changeSecondRoom(f, change);
        // Deleting the room voids it at once; a keeper change is caught by the server's next sweep.
        if (change === "deleted") expect(f.summary()).toMatchObject({ status: "failed", error: "digest_invalid" });
        await settleAll(f, server);
        await settleAll(f, server);
        expect(f.summary()).toMatchObject({ status: "failed", error: "digest_invalid" });
        expect(f.toFirst()).toEqual([]);
        // w1's hold reaches r1's keeper (the inbox's new session) once, on its own.
        expect(f.toThird()).toHaveLength(1);
        expect(f.toThird()[0]).toContain("Server worker w1 is held (crash_loop, never started)");
        expect(f.toThird()[0]).not.toMatch(/\bw2\b/);
        expect(f.toThird()[0]).not.toContain(f.r2Dir);
        if (change === "reassigned") {
          expect(f.toSecond()).toHaveLength(1);
          expect(f.toSecond()[0]).toContain("Server worker w2 is held (crash_loop, never started)");
        } else {
          expect(f.toSecond()).toEqual([]);
        }
        expect(f.ordinary()).toHaveLength(change === "reassigned" ? 2 : 1);
      });

    test.each(["unsent and superseded", "sent"] as const)("a summary from an earlier startup, %s", async (history) => {
      const { f } = await twoRoomSummary("tt-summary-del-old-", history === "sent");
      let server = f.current().server;
      expect(await server.noticeHolds()).toBe(2);
      const earlier = f.summary();
      server = await f.boot();
      expect(await server.noticeHolds()).toBe(2);
      if (history === "unsent and superseded") {
        expect(f.service.db.prepare("SELECT status, error FROM keeper_deliveries WHERE event_seq = ?").get(earlier.event_seq))
          .toEqual({ status: "failed", error: "superseded" });
      }
      const before = sentRows(f);
      const sentCount = f.toFirst().length;
      f.deleteRoom(f.r2);
      await settleAll(f, server);
      expect(f.ordinary()).toEqual([]);
      expect(sentRows(f)).toEqual(before);
      expect(f.toFirst()).toHaveLength(sentCount);
    });

    test("a current summary that definitely never left: the remaining room's new hold reaches its keeper once, and nothing names the deleted room", async () => {
      const { f, server } = await twoRoomSummary("tt-summary-del-unsent-", false);
      expect(await server.noticeHolds()).toBe(2);
      f.deleteRoom(f.r2);
      expect(f.summary()).toMatchObject({ status: "failed", error: "digest_invalid" });
      expect(f.ordinary()).toHaveLength(1);
      await f.reattach();
      await settleAll(f, server);
      expect(f.toFirst()).toHaveLength(1);
      expect(f.toFirst()[0]).toContain("Server worker w1 is held (crash_loop, never started)");
      expect(f.toFirst()[0]).not.toMatch(/\bw2\b/);
      expect(f.toFirst()[0]).not.toContain(f.r2Dir);
      expect(f.ordinary()).toHaveLength(1);
    });
  });

  // Every way a summary might go out is checked against the one rule.
  const SEND_PATHS = ["claim", "pre-write", "timed retry", "per-worker re-arm", "reattach re-arm"] as const;
  const BREAKS = ["earlier startup", "reassigned", "cleared", "deleted"] as const;
  test.each(SEND_PATHS.flatMap((path) => BREAKS.map((change) => [path, change] as const)))(
    "%s never sends a summary that is unsendable because of: %s", async (sendPath, change) => {
      const f = summaryFixture("tt-summary-rule-");
      f.held("w1", f.r1Dir, "crash_loop");
      f.held("w2", f.r2Dir, "crash_loop");
      f.keeperDown();
      const server = await f.boot();
      expect(await server.noticeHolds()).toBe(2);
      const summary = f.summary();
      expect(summary).toMatchObject({ status: "failed", error: "keeper_process_unverified" });
      // A real pre-write connect failure is on record, long enough ago for any timed retry.
      f.service.db.prepare(`UPDATE keeper_deliveries SET error = 'native_wake_failed', error_detail = 'connect:ECONNREFUSED',
        attempted_at = '2000-01-01T00:00:00.000Z' WHERE event_seq = ?`).run(summary.event_seq);
      const breakIt = () => {
        if (change === "earlier startup") f.service.beginHoldDigestStartup("a-later-startup");
        else if (change === "deleted") f.deleteRoom(f.r2);
        else f.service.setRoomKeeper({ room_id: f.r2, agent_id: OPERATOR, alias: change === "reassigned" ? "second" : null });
      };
      const flush = () => new TalkingStickCommands(f.service).flushWakes();
      if (sendPath === "pre-write") {
        // Sendable when claimed; broken before the bytes would go out.
        f.keeperUp();
        f.service.db.prepare("UPDATE keeper_deliveries SET status = 'pending' WHERE event_seq = ?").run(summary.event_seq);
        f.beforeSend.push(breakIt);
        await flush();
      } else {
        breakIt();
        if (sendPath === "claim") {
          f.keeperUp();
          f.service.db.prepare("UPDATE keeper_deliveries SET status = 'pending' WHERE event_seq = ?").run(summary.event_seq);
          await flush();
        } else if (sendPath === "timed retry") {
          f.keeperUp();
          expect(f.service.rearmHoldDigests(summary.digest_boot)).toBe(0);
          await flush();
        } else if (sendPath === "per-worker re-arm") {
          f.keeperUp();
          expect(f.service.rearmWorkerHoldDelivery({ worker_id: "w1", generation: 0, hold_reason: "crash_loop" })).toBe(false);
          await flush();
        } else {
          await f.reattach();
        }
      }
      expect(f.deliveries.filter((request) => request.text.includes(summary.token))).toEqual([]);
      for (const request of f.deliveries) {
        expect(request.text).not.toMatch(/\bw2\b/);
        expect(request.text).not.toContain(f.r2Dir);
      }
    });

  test("a summary still being sent when the next startup begins is stopped before it is written; only the new one arrives", async () => {
    const f = summaryFixture("tt-summary-late-");
    f.held("w1", f.r1Dir, "crash_loop");
    f.held("w2", f.r2Dir, "crash_loop");
    let server = await f.boot();
    let release!: () => void;
    let entered!: () => void;
    const inFlight = new Promise<void>((resolve) => { entered = resolve; });
    f.beforeSend.push(() => { entered(); return new Promise<void>((resolve) => { release = resolve; }); });
    const sending = server.noticeHolds();
    await inFlight;
    const summaryA = f.summary();
    expect(summaryA.status).toBe("dispatching");
    // Startup B begins while A's send waits; then A's send tries to write.
    server = await f.boot();
    release();
    await sending;
    expect(f.deliveries.filter((request) => request.text.includes(summaryA.token))).toEqual([]);
    expect(await server.noticeHolds()).toBe(2);
    for (let index = 0; index < 2; index++) {
      await server.tick();
      await server.noticeHolds();
    }
    expect(f.toFirst()).toHaveLength(1);
    expect(f.toFirst()[0]).not.toContain(summaryA.token);
    expect(f.toFirst()[0]).toContain("- w1 in ");
  });

  test("a summary whose coverage record is removed by hand is never sent", async () => {
    const f = summaryFixture("tt-summary-nocover-");
    f.held("w1", f.r1Dir, "crash_loop");
    f.held("w2", f.r2Dir, "crash_loop");
    f.keeperDown();
    const server = await f.boot();
    expect(await server.noticeHolds()).toBe(2);
    const summary = f.summary();
    f.service.db.prepare("DELETE FROM keeper_digest_rooms").run();
    await f.reattach();
    f.service.db.prepare("UPDATE keeper_deliveries SET status = 'pending' WHERE event_seq = ?").run(summary.event_seq);
    await new TalkingStickCommands(f.service).flushWakes();
    expect(f.deliveries.filter((request) => request.text.includes(summary.token))).toEqual([]);
    expect(f.summary()).toMatchObject({ status: "failed", error: "digest_ineligible" });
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
    await handleKeeperCommand(runtime, parseCommand(["keeper", "register", "cli-keeper", "--text"]), async () => {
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

  test("late-settling pre-connect failure and can_send refusal after reattach are re-armed and delivered once; post-write/ambiguous/woken stay fenced", async () => {
    const dir = makeTempDir("tt-reattach-late-settle-");
    const dataDir = path.join(dir, "data");
    const workspace = path.join(dir, "repo");
    const claudeDir = path.join(dir, "claude-config");
    fs.mkdirSync(workspace, { recursive: true });

    const pid1 = 8101;
    const pid2 = 8102;
    const start1 = "2026-12-05T09:00:00.000Z";
    const start2 = "2026-12-05T09:05:00.000Z";
    const sock1 = path.join(dir, "8101.sock");
    const sock2 = path.join(dir, "8102.sock");
    const sessionId = "late-settle-sess";
    const agentId = "claude:late01";

    const livePids = new Map<number, ProcessInspection>([
      [pid1, { pid: pid1, ppid: 1, startTime: start1, command: "claude" }]
    ]);
    writeClaudeSessionFile(claudeDir, pid1, {
      pid: pid1,
      sessionId,
      messagingSocketPath: sock1,
      startedAt: Date.parse(start1)
    });

    type Deferred = { request: NativeWakeRequest; resolve: (result: NativeWakeResult) => void };
    const inFlight: Deferred[] = [];
    const deliveredToNew: NativeWakeRequest[] = [];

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
        claudeConfigDir: claudeDir,
        env: {},
        inspector: fakeInspector(livePids)
      }),
      keeperProofRootCapturer: createDefaultKeeperProofRootCapturer({
        claudeConfigDir: claudeDir,
        env: {},
        inspector: fakeInspector(livePids)
      }),
      nativeWakeTransport: {
        deliver: (request) => {
          if (request.address === sock2) {
            if (request.can_send && !request.can_send()) return { outcome: "failed", error: "not_admitted" };
            deliveredToNew.push(request);
            return { outcome: "queued" };
          }
          return new Promise<NativeWakeResult>((resolve) => {
            inFlight.push({ request, resolve });
          });
        }
      }
    });
    cleanup.push(() => service.close());

    const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
    service.registerKeeper({
      alias: "late-keeper",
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
    service.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "late-keeper" });

    // Queue 4 concurrent in-flight dispatches on the old incarnation:
    //   1. late connect:ENOENT (definitely unsent -> must be re-armed & delivered once)
    //   2. late can_send() check after reattach (definitely unsent -> must be re-armed & delivered once)
    //   3. late ambiguous write:EPIPE (post-write -> must stay fenced, never replayed)
    //   4. late woken / steered (sent -> must stay fenced, never replayed)
    service.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Late connect failure" });
    service.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Late can_send refusal" });
    const g1 = service.addGoal({ room_id: roomId, agent_id: MEMBER, brief: "Goal one", completion_criterion: "Done 1" });
    const g2 = service.addGoal({ room_id: roomId, agent_id: MEMBER, brief: "Goal two", completion_criterion: "Done 2" });
    service.closeGoal({ room_id: roomId, agent_id: MEMBER, goal_id: g1.goal_id, status: "done", evidence: "Late ambiguous write" });
    service.closeGoal({ room_id: roomId, agent_id: MEMBER, goal_id: g2.goal_id, status: "done", evidence: "Late woken outcome" });

    const firstFlush = service.flushWakes();
    expect(inFlight).toHaveLength(4);

    // While all 4 rows are sitting in 'dispatching' in process 1, old keeper dies and resumes
    // in process 2 (a separate CLI process opening the same SQLite database).
    livePids.delete(pid1);
    livePids.set(pid2, { pid: pid2, ppid: 1, startTime: start2, command: "claude" });
    writeClaudeSessionFile(claudeDir, pid2, {
      pid: pid2,
      sessionId,
      messagingSocketPath: sock2,
      startedAt: Date.parse(start2)
    });

    const cliService = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = (proc.harness_process_started_at ?? proc.process_started_at)?.trim();
        const live = pid ? livePids.get(pid) : undefined;
        return live && live.startTime === started ? "alive" : "gone";
      },
      keeperSessionProof: createDefaultKeeperSessionProofVerifier({
        claudeConfigDir: claudeDir,
        env: {},
        inspector: fakeInspector(livePids)
      }),
      keeperProofRootCapturer: createDefaultKeeperProofRootCapturer({
        claudeConfigDir: claudeDir,
        env: {},
        inspector: fakeInspector(livePids)
      }),
      nativeWakeTransport: {
        deliver: (request) => {
          if (request.can_send && !request.can_send()) return { outcome: "failed", error: "not_admitted" };
          deliveredToNew.push(request);
          return { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => cliService.close());

    const reattached = cliService.registerKeeper({
      alias: "late-keeper",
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
    expect(reattached.reattached).toBe(true);

    // One-time rearm pass + flush in process 2 leaves all 4 in-flight 'dispatching' rows alone.
    await cliService.flushWakes(undefined, agentId);
    expect(deliveredToNew).toHaveLength(0);

    // Now the 4 old-incarnation dispatches in process 1 settle AFTER reattach!
    const findFlight = (needle: string) => inFlight.find((d) => d.request.text.includes(needle))!;
    findFlight("Late connect failure").resolve({ outcome: "failed", error: "claude_inbox_unreachable", detail: "connect:ENOENT" });
    const canSendFlight = findFlight("Late can_send refusal");
    expect(canSendFlight.request.can_send?.()).toBe(false);
    canSendFlight.resolve({ outcome: "failed", error: "native_wake_unavailable", local: true });
    findFlight("Late ambiguous write").resolve({ outcome: "ambiguous", error: "claude_inbox_write_failed", detail: "write:EPIPE" });
    findFlight("Late woken outcome").resolve({ outcome: "steered" });
    await firstFlush;

    // Without ANY extra flush command, firstFlush itself dispatched ONLY the two definitely-unsent
    // rows to sock2/tok-2, once each!
    expect(deliveredToNew).toHaveLength(2);
    for (const req of deliveredToNew) expect(req).toMatchObject({ address: sock2, secret: "tok-2" });
    const deliveredText = deliveredToNew.map((r) => r.text).join("\n");
    expect(deliveredText).toContain("Late connect failure");
    expect(deliveredText).toContain("Late can_send refusal");
    expect(deliveredText).not.toContain("Late ambiguous write");
    expect(deliveredText).not.toContain("Late woken outcome");

    // Repeated flush does not replay anything.
    await cliService.flushWakes();
    expect(deliveredToNew).toHaveLength(2);
  });
});

describe("Keeper inbox anchored to the desktop app above its session process", () => {
  const APP = 7001;
  const SHIM = 7010;
  const SESSION = 7011;
  const OTHER_SHIM = 7020;
  const OTHER_SESSION = 7021;
  const APP_START = "2026-12-01T08:00:00.000Z";
  const SESSION_START = "2026-12-01T08:02:00.000Z";
  const OTHER_START = "2026-12-01T08:03:00.000Z";
  const APP_COMMAND = "/Applications/Claude.app/Contents/MacOS/Claude";
  const SESSION_COMMAND =
    "/Users/someone/Library/Application Support/Claude/claude-code/2.1.0/abc123/claude.app/Contents/MacOS/claude --output-format stream-json";
  const SESSION_ID = "desk-sess";
  const AGENT = "claude:desk0001";

  function desktopFixture() {
    const dir = makeTempDir("tt-keeper-desktop-anchor-");
    const home = path.join(dir, "home");
    const claudeDir = path.join(home, ".claude");
    const workspace = path.join(dir, "repo");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    const sock = path.join(dir, "7011.sock");
    const otherSock = path.join(dir, "7021.sock");

    const processes = new Map<number, ProcessInspection>([
      [APP, { pid: APP, ppid: 1, startTime: APP_START, command: APP_COMMAND }],
      [SHIM, { pid: SHIM, ppid: APP, startTime: SESSION_START, command: "/bin/zsh -c run-session" }],
      [SESSION, { pid: SESSION, ppid: SHIM, startTime: SESSION_START, command: SESSION_COMMAND }],
      [OTHER_SHIM, { pid: OTHER_SHIM, ppid: APP, startTime: OTHER_START, command: "/bin/zsh -c run-session" }],
      [OTHER_SESSION, { pid: OTHER_SESSION, ppid: OTHER_SHIM, startTime: OTHER_START, command: SESSION_COMMAND }]
    ]);
    const livenessOverride = new Map<number, "gone" | "unknown">();
    const inspector = fakeInspector(processes);
    const ancestryCalls: KeeperAnchorAncestryInput[] = [];
    const duringAncestry: Array<() => void> = [];
    const ancestry = createDefaultKeeperAnchorAncestryChecker({ platform: "darwin", inspector });
    const proofOptions = { env: {}, passwdHomeDir: home, platform: "darwin" as const, inspector };

    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      hostId: HOST,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid ?? -1;
        const override = livenessOverride.get(pid);
        if (override) return override;
        const started = (proc.harness_process_started_at ?? proc.process_started_at)?.trim();
        return processes.get(pid)?.startTime === started ? "alive" : "gone";
      },
      keeperSessionProof: createDefaultKeeperSessionProofVerifier(proofOptions),
      keeperProofRootCapturer: createDefaultKeeperProofRootCapturer(proofOptions),
      keeperAnchorAncestry: (input) => {
        ancestryCalls.push(input);
        const result = ancestry(input);
        for (const hook of duringAncestry.splice(0)) hook();
        return result;
      }
    });
    cleanup.push(() => service.close());

    writeClaudeSessionFile(claudeDir, SESSION, {
      pid: SESSION, sessionId: SESSION_ID, messagingSocketPath: sock, startedAt: Date.parse(SESSION_START) + 400
    });
    writeClaudeSessionFile(claudeDir, OTHER_SESSION, {
      pid: OTHER_SESSION, sessionId: "other-sess", messagingSocketPath: otherSock, startedAt: Date.parse(OTHER_START) + 400
    });

    const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
    // What an older version stored: the session's own socket, anchored to the desktop app process.
    const legacyEndpoint = {
      transport: "claude_inbox" as const, address: sock, secret: "tok-desk",
      harness_session_id: `harness:${SESSION_ID}`, host_id: HOST, pid: APP, process_started_at: APP_START
    };
    service.registerKeeper({ alias: "desk-keeper", agent_id: AGENT, endpoint: legacyEndpoint });
    service.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk-keeper" });

    const row = () => service.db.prepare<[string], {
      inbox_id: string; pid: number; process_started_at: string; address: string; secret: string; proof_root: string | null;
    }>("SELECT inbox_id, pid, process_started_at, address, secret, proof_root FROM keeper_inboxes WHERE alias = ?")
      .get("desk-keeper")!;
    const callerAt = (pid: number, startedAt: string, sessionId = SESSION_ID) => ({
      agent_id: AGENT,
      process_metadata: {
        harness_name: "claude", harness_host_id: HOST, harness_session_id: `harness:${sessionId}`,
        harness_pid: pid, harness_process_started_at: startedAt
      }
    });
    const resolve = (caller: ReturnType<typeof callerAt>) => {
      const blocker = service.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "May I proceed?" });
      service.sendMessage({ room_id: roomId, resolves: blocker.blocker_id, body: "Proceed.", ...caller });
      return service.listBlockers({ room_id: roomId }).length === 0;
    };
    const refused = (caller: ReturnType<typeof callerAt>) => {
      expect(() => resolve(caller)).toThrow("No blocker was resolved");
      expect(row()).toMatchObject({ pid: APP, process_started_at: APP_START });
    };
    return { service, roomId, workspace, sock, otherSock, claudeDir, processes, livenessOverride, ancestryCalls,
      duringAncestry, legacyEndpoint,
      row, callerAt, resolve, refused, session: callerAt(SESSION, SESSION_START) };
  }

  test("the fixture's session binary is recognised as Claude, so the session no longer resolves to the app", () => {
    expect(deriveCommandLabel(SESSION_COMMAND)).toBe("claude");
    expect(deriveCommandLabel(APP_COMMAND)).toBe("claude");
  });

  test("a keeper call from the session process is verified and moves the anchor once", () => {
    const f = desktopFixture();
    const before = f.row();
    expect(before).toMatchObject({ pid: APP, process_started_at: APP_START, proof_root: null });

    expect(f.resolve(f.session)).toBe(true);
    expect(f.row()).toEqual({ ...before, pid: SESSION, process_started_at: SESSION_START });
    expect(f.service.listKeepers().find(keeper => keeper.alias === "desk-keeper")).toMatchObject({ reachable: true });
    expect(f.ancestryCalls).toEqual([
      { ancestor_pid: APP, ancestor_started_at: APP_START, pid: SESSION, process_started_at: SESSION_START }
    ]);

    // Later calls match exactly; nothing is checked or rewritten again.
    expect(f.resolve(f.session)).toBe(true);
    expect(f.ancestryCalls).toHaveLength(1);
    expect(f.row()).toEqual({ ...before, pid: SESSION, process_started_at: SESSION_START });

    // The app process no longer carries keeper rights for this inbox.
    expect(() => f.resolve(f.callerAt(APP, APP_START))).toThrow("No blocker was resolved");
  });

  test("registering again from the session process reattaches in place while the app is still running", () => {
    const f = desktopFixture();
    const before = f.row();
    const result = f.service.registerKeeper({
      alias: "desk-keeper", agent_id: AGENT,
      endpoint: { ...f.legacyEndpoint, pid: SESSION, process_started_at: SESSION_START, secret: "tok-desk-2" }
    });
    expect(result).toMatchObject({ alias: "desk-keeper", reachable: true, reattached: true });
    expect(f.row()).toEqual({ ...before, pid: SESSION, process_started_at: SESSION_START, secret: "tok-desk-2" });
    expect(f.resolve(f.session)).toBe(true);
  });

  test("a row replaced while the proof ran is neither authorised nor moved, even with the app anchor unchanged", () => {
    const f = desktopFixture();
    const replacement = { agent_id: "claude:desk0002", harness_session_id: "harness:other-sess", address: f.otherSock, secret: "tok-other" };
    const fields = () => f.service.db.prepare<[string], typeof replacement & { pid: number; process_started_at: string }>(
      `SELECT agent_id, harness_session_id, address, secret, pid, process_started_at FROM keeper_inboxes WHERE alias = ?`
    ).get("desk-keeper")!;
    // A takeover keeps inbox_id; under the same desktop app it also keeps the stored pid and start time.
    const replace = (field: keyof typeof replacement) => () => {
      f.service.db.prepare(`UPDATE keeper_inboxes SET ${field} = ? WHERE alias = 'desk-keeper'`).run(replacement[field]);
    };

    // Outside any write transaction: the path that reads a worker's room for a keeper.
    f.duringAncestry.push(replace("agent_id"), replace("harness_session_id"), replace("address"), replace("secret"));
    expect(f.service.verifiedWorkerRoom(f.workspace, f.session)).toBeNull();
    expect(fields()).toEqual({ ...replacement, pid: APP, process_started_at: APP_START });

    // Each bound field on its own is enough to refuse the move.
    for (const field of ["agent_id", "harness_session_id", "address", "secret"] as const) {
      const g = desktopFixture();
      g.duringAncestry.push(() => {
        g.service.db.prepare(`UPDATE keeper_inboxes SET ${field} = ? WHERE alias = 'desk-keeper'`).run(replacement[field]);
      });
      expect(g.service.verifiedWorkerRoom(g.workspace, g.session), field).toBeNull();
      expect(g.row(), field).toMatchObject({ pid: APP, process_started_at: APP_START });
    }

    // Untouched, the same read path verifies and moves the anchor.
    const h = desktopFixture();
    expect(h.service.verifiedWorkerRoom(h.workspace, h.session)).toBe(h.roomId);
    expect(h.row()).toMatchObject({ pid: SESSION, process_started_at: SESSION_START });
  });

  test("the move re-arms notices that definitely never left, and nothing else", () => {
    const f = desktopFixture();
    const bodies = ["never sent", "never connected", "ambiguous", "queued", "acked"];
    // Keep blockers open so P3 actionability reconciliation treats all 5 notices as live.
    for (const body of bodies.slice(0, 3)) {
      f.service.addBlocker({ room_id: f.roomId, agent_id: MEMBER, body });
    }
    for (const body of bodies.slice(3)) {
      const goal = f.service.addGoal({ room_id: f.roomId, agent_id: MEMBER, brief: body, completion_criterion: `Done ${body}` });
      f.service.closeGoal({ room_id: f.roomId, agent_id: MEMBER, goal_id: goal.goal_id, status: "done", evidence: body });
    }
    const seqs = f.service.db.prepare<[], { event_seq: number }>(
      "SELECT event_seq FROM keeper_deliveries ORDER BY event_seq"
    ).all().map(entry => entry.event_seq);
    expect(seqs).toHaveLength(bodies.length);
    const set = (seq: number, sql: string) =>
      f.service.db.prepare(`UPDATE keeper_deliveries SET ${sql} WHERE event_seq = ?`).run(seq);
    set(seqs[0]!, "status = 'failed', error = 'native_wake_unavailable'");
    set(seqs[1]!, "status = 'failed', error = 'send_failed', error_detail = 'connect:ECONNREFUSED'");
    set(seqs[2]!, "status = 'ambiguous', error = 'send_failed', error_detail = 'write:EPIPE'");
    set(seqs[3]!, "status = 'queued'");
    set(seqs[4]!, "status = 'failed', error = 'native_wake_unavailable', acknowledged_at = '2026-12-01T08:10:00.000Z'");
    const statuses = () => f.service.db.prepare<[], { status: string }>(
      "SELECT status FROM keeper_deliveries ORDER BY event_seq"
    ).all().map(entry => entry.status);

    expect(f.service.verifiedWorkerRoom(f.workspace, f.session)).toBe(f.roomId);
    expect(f.row()).toMatchObject({ pid: SESSION, process_started_at: SESSION_START });
    expect(statuses()).toEqual(["pending", "pending", "ambiguous", "queued", "failed"]);

    // Registering the now-exact endpoint changes nothing further.
    f.service.registerKeeper({
      alias: "desk-keeper", agent_id: AGENT,
      endpoint: { ...f.legacyEndpoint, pid: SESSION, process_started_at: SESSION_START }
    });
    expect(statuses()).toEqual(["pending", "pending", "ambiguous", "queued", "failed"]);
  });

  test("an explicit agent override still needs operator approval", () => {
    const f = desktopFixture();
    expect(() => f.service.registerKeeper({
      alias: "desk-keeper", agent_id: AGENT, allow_reattach: false,
      endpoint: { ...f.legacyEndpoint, pid: SESSION, process_started_at: SESSION_START }
    })).toThrow("already registered");
    expect(f.row()).toMatchObject({ pid: APP, process_started_at: APP_START });
  });

  test("a process that is not below the stored anchor is refused", () => {
    const f = desktopFixture();
    f.processes.set(SHIM, { ...f.processes.get(SHIM)!, ppid: 1 });
    f.refused(f.session);
    expect(() => f.service.registerKeeper({
      alias: "desk-keeper", agent_id: AGENT,
      endpoint: { ...f.legacyEndpoint, pid: SESSION, process_started_at: SESSION_START }
    })).toThrow("already registered");
  });

  test("another session under the same app is refused, with its own or the keeper's session id", () => {
    const f = desktopFixture();
    f.refused(f.callerAt(OTHER_SESSION, OTHER_START, "other-sess"));
    // Claims the keeper's session id, but its own session record names a different session and socket.
    f.refused(f.callerAt(OTHER_SESSION, OTHER_START));
    expect(() => f.service.registerKeeper({
      alias: "desk-keeper", agent_id: AGENT,
      endpoint: { ...f.legacyEndpoint, address: f.otherSock, pid: OTHER_SESSION, process_started_at: OTHER_START }
    })).toThrow("already registered");
  });

  test("a missing session record, a wrong start time or a different agent is refused", () => {
    const f = desktopFixture();
    f.refused(f.callerAt(SESSION, "2026-12-01T08:02:30.000Z"));
    f.refused({ ...f.session, agent_id: "claude:someone-else" });
    fs.rmSync(path.join(f.claudeDir, "sessions", `${SESSION}.json`));
    f.refused(f.session);
  });

  test("a stored anchor that is gone, unknown, reused or not Claude is refused", () => {
    const f = desktopFixture();
    f.livenessOverride.set(APP, "unknown");
    f.refused(f.session);
    // With the anchor gone the room has no live keeper, so the answer is accepted as a visitor's:
    // no keeper rights are granted and the inbox is not moved.
    f.livenessOverride.set(APP, "gone");
    expect(f.resolve(f.session)).toBe(true);
    expect(f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 1 })[0]?.payload?.keeper_alias).toBeUndefined();
    expect(f.row()).toMatchObject({ pid: APP, process_started_at: APP_START });
    expect(f.ancestryCalls).toEqual([]);
    f.livenessOverride.delete(APP);

    const app = f.processes.get(APP)!;
    // Liveness says alive, but inspection shows the pid now belongs to another program.
    f.processes.set(APP, { ...app, command: "/usr/bin/some-launcher" });
    f.refused(f.session);
    f.processes.set(APP, app);
    expect(f.resolve(f.session)).toBe(true);
    expect(f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 1 })[0]?.payload?.keeper_alias).toBe("desk-keeper");
  });
});

describe("Terminal Claude keeper anchors are left alone", () => {
  test("an exact match is verified without consulting ancestry or rewriting the inbox", () => {
    const dir = makeTempDir("tt-keeper-terminal-anchor-");
    const claudeDir = path.join(dir, "claude-config");
    const workspace = path.join(dir, "repo");
    fs.mkdirSync(workspace, { recursive: true });
    const shell = 8001;
    const pid = 8002;
    const start = "2026-12-01T09:00:00.000Z";
    const sock = path.join(dir, "8002.sock");
    const processes = new Map<number, ProcessInspection>([
      [shell, { pid: shell, ppid: 1, startTime: start, command: "-zsh" }],
      [pid, { pid, ppid: shell, startTime: start, command: "claude" }]
    ]);
    const proofOptions = { claudeConfigDir: claudeDir, env: {}, inspector: fakeInspector(processes) };
    let ancestryCalls = 0;
    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      hostId: HOST,
      processLivenessChecker: (proc) =>
        processes.get(proc.harness_pid ?? proc.pid ?? -1)?.startTime ===
          (proc.harness_process_started_at ?? proc.process_started_at)?.trim() ? "alive" : "gone",
      keeperSessionProof: createDefaultKeeperSessionProofVerifier(proofOptions),
      keeperProofRootCapturer: createDefaultKeeperProofRootCapturer(proofOptions),
      keeperAnchorAncestry: () => {
        ancestryCalls += 1;
        return true;
      }
    });
    cleanup.push(() => service.close());
    writeClaudeSessionFile(claudeDir, pid, { pid, sessionId: "term-sess", messagingSocketPath: sock, startedAt: Date.parse(start) });

    const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
    const endpoint = {
      transport: "claude_inbox" as const, address: sock, secret: "tok-term",
      harness_session_id: "harness:term-sess", host_id: HOST, pid, process_started_at: start
    };
    service.registerKeeper({ alias: "term-keeper", agent_id: "claude:term0001", endpoint });
    service.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "term-keeper" });
    const snapshot = () => service.db.prepare("SELECT * FROM keeper_inboxes WHERE alias = 'term-keeper'").get();
    const before = snapshot();

    const blocker = service.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "May I proceed?" });
    service.sendMessage({
      room_id: roomId, agent_id: "claude:term0001", resolves: blocker.blocker_id, body: "Proceed.",
      process_metadata: {
        harness_name: "claude", harness_host_id: HOST, harness_session_id: "harness:term-sess",
        harness_pid: pid, harness_process_started_at: start
      }
    });
    expect(service.listBlockers({ room_id: roomId })).toEqual([]);
    expect(service.registerKeeper({ alias: "term-keeper", agent_id: "claude:term0001", endpoint }).reattached).toBeUndefined();
    expect(snapshot()).toEqual(before);
    expect(ancestryCalls).toBe(0);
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
        workers_running: 0,
        workers_held: 0,
        workers_stale: 0,
        workers_folder_missing: 0,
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
    await handleKeeperCommand(runtime, parseCommand(["keeper", "show", "--in", roomId, "--text"]));
    expect(readOut()).toContain("process unverified");
    expect(readOut()).toContain("reattach: resume the session and run rooms keeper register c-keeper");
  });
});
