import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickService } from "../src/service.js";
import { createSystemNativeWakeTransport } from "../src/native-wake.js";
import { launchAgentPlist, parseLaunchAgentPlist } from "../src/server/launchd.js";
import {
  acquireOwnerLock,
  readServerOwnerLock,
  resolveLiveServerSocket
} from "../src/server/daemon.js";
import { startIntakeServer, type IntakeMessage } from "../src/server/intake.js";
import { deliveryTokenHash, recordManagedMembership } from "../src/server/membership-gc.js";
import { prepareServerRoot, readKnownSocketPaths, readLastSocketPath, ServerPathTooLongError, serverRootFor } from "../src/server/root.js";
import { runServer, serverPaths } from "../src/server/run.js";
import {
  privateSocketName,
  resolveBindSocketPath,
  socketIdFor,
  socketPathMax,
  validateExplicitSocketDir
} from "../src/server/socket-path.js";
import { ServerStore } from "../src/server/state.js";
import { handleServerCommand } from "../src/cli/server-commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* ignore */ }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("server socket path resolution and fallback", () => {
  test.skipIf(process.platform === "win32")("default placement is short and independent of HOME length", () => {
    const base = makeTempDir("tt-sp-");
    const longHome = path.join(base, "u".repeat(60), "h".repeat(60));
    const dataDir = path.join(base, "data");
    const tmpRoot = path.join(base, "t");
    fs.mkdirSync(longHome, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(tmpRoot, { recursive: true });

    const root = serverRootFor(dataDir, { HOME: longHome });
    expect(Buffer.byteLength(root.dir)).toBeGreaterThan(120);

    const bound = resolveBindSocketPath(root.dir, { env: { HOME: longHome }, tmpRoot });
    expect(bound.placement).toBe("tmp");
    expect(Buffer.byteLength(bound.socketPath)).toBeLessThanOrEqual(socketPathMax());
    const priv = path.join(bound.dir, privateSocketName(path.basename(bound.socketPath)));
    expect(Buffer.byteLength(priv)).toBeLessThanOrEqual(socketPathMax());
    expect(fs.statSync(bound.dir).mode & 0o777).toBe(0o700);
  });

  test.skipIf(process.platform === "win32")("squatted /tmp/tt-srv-<uid> (symlink or world-writable) falls back to a private mkdtemp dir", () => {
    const uid = process.getuid!();
    const stateDir = makeTempDir("tt-sq-st-");

    // Case 1: world-writable squatted directory
    const tmp1 = makeTempDir("tt-sq1-");
    const squatted1 = path.join(tmp1, `tt-srv-${uid}`);
    fs.mkdirSync(squatted1, { mode: 0o777 });
    fs.chmodSync(squatted1, 0o777);
    const res1 = resolveBindSocketPath(stateDir, { env: {}, tmpRoot: tmp1, uid });
    expect(res1.placement).toBe("tmp_mkdtemp");
    expect(res1.dir).not.toBe(squatted1);
    expect(fs.lstatSync(res1.dir).mode & 0o777).toBe(0o700);
    cleanups.push(() => fs.rmSync(res1.dir, { recursive: true, force: true }));

    // Case 2: symlink planted at tt-srv-<uid>
    const tmp2 = makeTempDir("tt-sq2-");
    const target2 = path.join(tmp2, "elsewhere");
    fs.mkdirSync(target2, { mode: 0o700 });
    fs.symlinkSync(target2, path.join(tmp2, `tt-srv-${uid}`));
    const res2 = resolveBindSocketPath(stateDir, { env: {}, tmpRoot: tmp2, uid });
    expect(res2.placement).toBe("tmp_mkdtemp");
    expect(fs.lstatSync(res2.dir).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(res2.dir).mode & 0o777).toBe(0o700);
    cleanups.push(() => fs.rmSync(res2.dir, { recursive: true, force: true }));
  });

  test.skipIf(process.platform === "win32")("Linux uses trusted 0700 XDG_RUNTIME_DIR and ignores untrusted ones", () => {
    const uid = process.getuid!();
    const stateDir = makeTempDir("tt-xdg-st-");
    const base = makeTempDir("tt-xdg-");
    const goodRuntime = path.join(base, "run");
    const badRuntime = path.join(base, "bad");
    const tmpRoot = path.join(base, "t");
    fs.mkdirSync(goodRuntime, { mode: 0o700 });
    fs.chmodSync(goodRuntime, 0o700);
    fs.mkdirSync(badRuntime, { mode: 0o755 });
    fs.chmodSync(badRuntime, 0o755);
    fs.mkdirSync(tmpRoot, { mode: 0o755 });

    const good = resolveBindSocketPath(stateDir, {
      env: { XDG_RUNTIME_DIR: goodRuntime }, platform: "linux", uid, tmpRoot
    });
    expect(good.placement).toBe("xdg_runtime");
    expect(good.dir).toBe(path.join(fs.realpathSync(goodRuntime), "tt-srv"));

    const fallback = resolveBindSocketPath(stateDir, {
      env: { XDG_RUNTIME_DIR: badRuntime }, platform: "linux", uid, tmpRoot
    });
    expect(fallback.placement).toBe("tmp");
  });

  test.skipIf(process.platform === "win32")("explicit TT_SERVER_SOCKET_DIR has no silent fallback and budgets the private bind name", () => {
    const stateDir = makeTempDir("tt-ex-st-");
    expect(() => validateExplicitSocketDir(stateDir, { TT_SERVER_SOCKET_DIR: "relative/dir" })).toThrow("absolute");

    const longSocketDir = path.join(makeTempDir("tt-ex-"), "s".repeat(90));
    expect(() => resolveBindSocketPath(stateDir, { env: { TT_SERVER_SOCKET_DIR: longSocketDir } }))
      .toThrow(ServerPathTooLongError);
    expect(() => resolveBindSocketPath(stateDir, { env: { TT_SERVER_SOCKET_DIR: longSocketDir } }))
      .toThrow("TT_SERVER_SOCKET_DIR");
  });

  test("win32 returns a named pipe without throwing under a long HOME", () => {
    const stateDir = "/tmp/some-state-dir";
    const resolved = resolveBindSocketPath(stateDir, {
      env: { HOME: "C:\\Users\\" + "a".repeat(120) },
      platform: "win32"
    });
    expect(resolved.placement).toBe("win32_pipe");
    expect(resolved.socketPath).toBe(`\\\\.\\pipe\\tt-srv-${socketIdFor(stateDir)}`);
  });
});

describe("intake bind-private-rename and reap protection", () => {
  test.skipIf(process.platform === "win32")("closing an old listener never removes a file placed at the public path", async () => {
    const dir = makeTempDir("tt-ren-");
    fs.chmodSync(dir, 0o700);
    const socketPath = path.join(dir, "public.sock");
    const intake = await startIntakeServer(socketPath, () => ({ outcome: "queued" }));
    cleanups.push(() => intake.close());
    expect(fs.lstatSync(socketPath).mode & 0o777).toBe(0o600);

    // Simulate a reap followed by an unexpected regular file at the same pathname.
    fs.unlinkSync(socketPath);
    fs.writeFileSync(socketPath, "keep-me", "utf8");

    await expect(intake.ensureListening()).rejects.toThrow("Refusing to replace non-socket");
    expect(fs.readFileSync(socketPath, "utf8")).toBe("keep-me");

    await intake.close();
    expect(fs.existsSync(socketPath)).toBe(true);
    expect(fs.readFileSync(socketPath, "utf8")).toBe("keep-me");
  });

  test.skipIf(process.platform === "win32")("ensureListening refreshes timestamps without changing inode", async () => {
    const dir = makeTempDir("tt-touch-");
    fs.chmodSync(dir, 0o700);
    const socketPath = path.join(dir, "touch.sock");
    let clock = Date.now();
    const intake = await startIntakeServer(socketPath, () => ({ outcome: "queued" }), {
      now: () => clock,
      touchIntervalMs: 1_000
    });
    cleanups.push(() => intake.close());

    const before = fs.lstatSync(socketPath);
    clock += 10_000;
    const rebound = await intake.ensureListening();
    expect(rebound).toBe(false);
    const after = fs.lstatSync(socketPath);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs);
  });

  test.skipIf(process.platform === "win32")("unlinking the socket during a live run rebounds on tick and delivers stranded wakes", async () => {
    const base = makeTempDir("tt-reap-");
    const longHome = path.join(base, "h".repeat(60), "o".repeat(60));
    const dataDir = path.join(base, "data");
    const roomDir = path.join(base, "room");
    const tmpRoot = path.join(base, "t");
    for (const dir of [longHome, dataDir, roomDir, tmpRoot]) fs.mkdirSync(dir, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: longHome };
    delete env.TT_SERVER_STATE_DIR;
    delete env.TT_SERVER_SOCKET_DIR;
    delete env.XDG_STATE_HOME;
    delete env.XDG_RUNTIME_DIR;

    const root = prepareServerRoot(dataDir, env);
    const paths = serverPaths(root.dir);
    const store = new ServerStore(paths.database);
    cleanups.push(() => store.close());
    store.addWorker({
      worker_id: "w1",
      harness: "claude",
      cwd: roomDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, "human:op", new Date().toISOString());

    const service = new TalkingStickService({
      dataDir,
      nativeWakeTransport: createSystemNativeWakeTransport({ timeout_ms: 1_000 })
    });
    cleanups.push(() => service.close());

    const adapter = new FakeAdapter("claude");
    const logs: string[] = [];
    const controller = new AbortController();
    const running = runServer({
      dataDir,
      adapters: { claude: adapter },
      signal: controller.signal,
      tickIntervalMs: 40,
      log: (line) => logs.push(line),
      processLiveness: () => "alive",
      service,
      env,
      tmpRoot
    });
    cleanups.push(async () => {
      controller.abort();
      await running.catch(() => {});
    });

    const waitFor = async (predicate: () => boolean, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(predicate()).toBe(true);
    };

    // Wait for daemon bind and worker start.
    await waitFor(() => adapter.handles.length === 1);
    const handle = adapter.last;
    handle.emit({ type: "session", session_id: "fake-session-1" });
    handle.emit({ type: "state", state: "idle" });

    const owner = readServerOwnerLock(paths.lock);
    expect(typeof owner).toBe("object");
    const liveSocket = typeof owner === "object" ? owner.socket_path : undefined;
    expect(liveSocket).toBeTruthy();
    expect(liveSocket!.startsWith(fs.realpathSync(tmpRoot))).toBe(true);
    expect(readLastSocketPath(root.dir)).toBe(liveSocket);

    // Join the worker & a sender to the room with the worker's live server endpoint.
    const joined = service.joinPath({
      agent_id: "claude:w1",
      context_path: roomDir,
      process_metadata: {
        harness_name: "claude",
        harness_session_id: "harness:fake-session-1",
        harness_host_id: os.hostname(),
        harness_pid: handle.pid,
        harness_process_started_at: handle.processStartedAt,
        session_kind: "harness_cli"
      }
    });
    service.joinPath({ agent_id: "human:op", context_path: roomDir });
    const endpointAddress = handle.spec.server_env!.TT_SERVER_ENDPOINT!;
    const endpointSecret = handle.spec.server_env!.TT_SERVER_TOKEN!;
    service.registerNativeWakeEndpoint({
      room_id: joined.room_id,
      agent_id: "claude:w1",
      transport: "server",
      address: endpointAddress,
      secret: endpointSecret,
      harness_session_id: "harness:fake-session-1",
      host_id: os.hostname()
    });
    service.registerStandby({ room_id: joined.room_id, agent_id: "claude:w1", transport: "manual" });

    // Complete bootstrap turn if one was queued before our test send.
    await waitFor(() => handle.submitted.length >= 1);
    handle.emit({ type: "turn_completed", native_turn_id: "boot", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    // Simulate /tmp reaping the bound socket right before a message arrives.
    const beforeCount = handle.submitted.length;
    fs.unlinkSync(liveSocket!);
    const firstSend = await service.sendMessageAndWake({
      room_id: joined.room_id,
      agent_id: "human:op",
      to_agent_id: "claude:w1",
      body: "stranded during reap"
    });
    expect(firstSend.delivery_status).toBe("unreachable");
    expect(firstSend.delivery_transport).toBe("server");
    expect(firstSend.delivery_error_detail).toBe("connect:ENOENT");

    // On the next tick, the daemon rebinds and flushes the stranded wake automatically.
    await waitFor(() => logs.some((line) => line.includes("intake socket missing; rebound")));
    await waitFor(() => handle.submitted.slice(beforeCount).some((item) => item.text.includes("stranded during reap")));
    const recoveredEnvelope = handle.submitted.slice(beforeCount).find((item) => item.text.includes("stranded during reap"))!;
    const ackMatch = /tt ack ([a-z0-9]+)/.exec(recoveredEnvelope.text);
    expect(ackMatch).toBeTruthy();
    service.acknowledgeNativeDelivery({
      agent_id: "claude:w1",
      token: ackMatch![1],
      harness_session_id: "harness:fake-session-1"
    });
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    // A subsequent fresh message also delivers over the rebound socket.
    service.registerStandby({ room_id: joined.room_id, agent_id: "claude:w1", transport: "manual" });
    const secondSend = await service.sendMessageAndWake({
      room_id: joined.room_id,
      agent_id: "human:op",
      to_agent_id: "claude:w1",
      body: "fresh after rebind"
    });
    expect(secondSend.delivery_status).toBe("endpoint");
    expect(secondSend.delivery_transport).toBe("server");
    expect(secondSend.delivery_state).toBe("queued");
    await waitFor(() => handle.submitted.some((item) => item.text.includes("fresh after rebind")));
  });

  test.skipIf(process.platform === "win32")("raced ENOENT committed after rebind recovers on a later healthy tick, while permanent refusals are not retried", async () => {
    const base = makeTempDir("tt-race-");
    const dataDir = path.join(base, "data");
    const roomDir = path.join(base, "room");
    const stateBase = path.join(base, "state");
    const socketDir = path.join(base, "sock");
    for (const dir of [dataDir, roomDir, stateBase, socketDir]) fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(socketDir, 0o700);

    const env: NodeJS.ProcessEnv = { ...process.env, TT_SERVER_STATE_DIR: stateBase, TT_SERVER_SOCKET_DIR: socketDir };
    const root = prepareServerRoot(dataDir, env);
    const paths = serverPaths(root.dir);
    const store = new ServerStore(paths.database);
    cleanups.push(() => store.close());
    store.addWorker({
      worker_id: "w1",
      harness: "claude",
      cwd: roomDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, "human:op", new Date().toISOString());

    const realTransport = createSystemNativeWakeTransport({ timeout_ms: 1_000 });
    let holdFirstFailure = false;
    let releaseFailure: (() => void) | null = null;
    const heldPromise = new Promise<void>((resolve) => { releaseFailure = resolve; });
    let failureCaptured: (() => void) | null = null;
    const capturedPromise = new Promise<void>((resolve) => { failureCaptured = resolve; });

    const service = new TalkingStickService({
      dataDir,
      nativeWakeTransport: {
        inspectCodexTurn: realTransport.inspectCodexTurn,
        async deliver(request) {
          const result = await realTransport.deliver(request);
          if (holdFirstFailure && request.transport === "server" && result.outcome === "failed") {
            holdFirstFailure = false;
            failureCaptured?.();
            await heldPromise;
          }
          return result;
        }
      }
    });
    cleanups.push(() => service.close());

    const adapter = new FakeAdapter("claude");
    const logs: string[] = [];
    const controller = new AbortController();
    const running = runServer({
      dataDir,
      adapters: { claude: adapter },
      signal: controller.signal,
      tickIntervalMs: 30,
      log: (line) => logs.push(line),
      processLiveness: () => "alive",
      service,
      env
    });
    cleanups.push(async () => {
      controller.abort();
      await running.catch(() => {});
    });

    const waitFor = async (predicate: () => boolean, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(predicate()).toBe(true);
    };

    await waitFor(() => adapter.handles.length === 1);
    const handle = adapter.last;
    handle.emit({ type: "session", session_id: "race-sess-1" });
    handle.emit({ type: "state", state: "idle" });

    const owner = readServerOwnerLock(paths.lock);
    const liveSocket = typeof owner === "object" && typeof owner.socket_path === "string" ? owner.socket_path : "";
    expect(liveSocket).toBeTruthy();

    const joined = service.joinPath({
      agent_id: "claude:w1",
      context_path: roomDir,
      process_metadata: {
        harness_name: "claude",
        harness_session_id: "harness:race-sess-1",
        harness_host_id: os.hostname(),
        harness_pid: handle.pid,
        harness_process_started_at: handle.processStartedAt,
        session_kind: "harness_cli"
      }
    });
    service.joinPath({ agent_id: "human:op", context_path: roomDir });
    service.registerNativeWakeEndpoint({
      room_id: joined.room_id,
      agent_id: "claude:w1",
      transport: "server",
      address: handle.spec.server_env!.TT_SERVER_ENDPOINT!,
      secret: handle.spec.server_env!.TT_SERVER_TOKEN!,
      harness_session_id: "harness:race-sess-1",
      host_id: os.hostname()
    });
    service.registerStandby({ room_id: joined.room_id, agent_id: "claude:w1", transport: "manual" });
    await waitFor(() => handle.submitted.length >= 1);
    handle.emit({ type: "turn_completed", native_turn_id: "boot", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    // Unlink socket, start send so transport gets real connect:ENOENT, hold commit until AFTER rebind logs.
    const beforeCount = handle.submitted.length;
    holdFirstFailure = true;
    fs.unlinkSync(liveSocket);
    const pendingSend = service.sendMessageAndWake({
      room_id: joined.room_id,
      agent_id: "human:op",
      to_agent_id: "claude:w1",
      body: "raced after rebind"
    });
    await capturedPromise;
    await waitFor(() => logs.some((line) => line.includes("intake socket missing; rebound")));
    // Now allow the sender to commit its failed ENOENT after the rebound tick already ran.
    releaseFailure!();
    const firstResult = await pendingSend;
    expect(firstResult.delivery_status).toBe("unreachable");
    expect(firstResult.delivery_error_detail).toBe("connect:ENOENT");

    // A later healthy tick recovers and delivers the raced wake automatically.
    await waitFor(() => handle.submitted.slice(beforeCount).some((item) => item.text.includes("raced after rebind")));

    // Permanent refusal (no connect:* detail) must NOT be retried by flushServerWakes.
    service.db.prepare(`UPDATE member_wake_endpoints
      SET last_status = 'failed', last_error = 'wake_delivery_failed', last_error_detail = NULL,
          awaiting_wait = 0, wake_pending = 1
      WHERE room_id = ? AND agent_id = 'claude:w1' AND transport = 'server'`).run(joined.room_id);
    expect(await service.flushServerWakes(liveSocket)).toBe(0);

    // Pre-armed wake_pending = 1 connect failure (e.g. interrupted between re-arm and dispatch) IS picked up.
    service.db.prepare(`UPDATE member_wake_endpoints
      SET last_status = 'failed', last_error = 'wake_delivery_failed', last_error_detail = 'connect:ENOENT',
          awaiting_wait = 0, wake_pending = 1
      WHERE room_id = ? AND agent_id = 'claude:w1' AND transport = 'server'`).run(joined.room_id);
    expect(await service.flushServerWakes(liveSocket)).toBe(1);
  });

  test.skipIf(process.platform === "win32")("a SQLITE_BUSY failure during wake retry does not delay or skip worker reconciliation on that tick", async () => {
    const base = makeTempDir("tt-busy-");
    const dataDir = path.join(base, "data");
    const roomDir = path.join(base, "room");
    const stateBase = path.join(base, "state");
    const socketDir = path.join(base, "sock");
    for (const dir of [dataDir, roomDir, stateBase, socketDir]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o700);
    }

    const env: NodeJS.ProcessEnv = { ...process.env, TT_SERVER_STATE_DIR: stateBase, TT_SERVER_SOCKET_DIR: socketDir };
    const root = prepareServerRoot(dataDir, env);
    const paths = serverPaths(root.dir);
    const store = new ServerStore(paths.database);
    cleanups.push(() => store.close());
    store.addWorker({
      worker_id: "wbusy",
      harness: "claude",
      cwd: roomDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, "human:op", new Date().toISOString());

    const service = new TalkingStickService({ dataDir });
    cleanups.push(() => service.close());
    let failOnce = true;
    const origFlush = service.flushServerWakes.bind(service);
    service.flushServerWakes = async (sock: string) => {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      }
      return origFlush(sock);
    };

    const adapter = new FakeAdapter("claude");
    const logs: string[] = [];
    const controller = new AbortController();
    // Long tickIntervalMs proves the worker starts on the very first tick despite SQLITE_BUSY in flushServerWakes.
    const running = runServer({
      dataDir,
      adapters: { claude: adapter },
      signal: controller.signal,
      tickIntervalMs: 30_000,
      log: (line) => logs.push(line),
      processLiveness: () => "alive",
      service,
      env
    });
    cleanups.push(async () => {
      controller.abort();
      await running.catch(() => {});
    });

    const deadline = Date.now() + 3_000;
    while ((adapter.handles.length < 1 || !logs.some((l) => l.includes("server wake retry failed"))) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(adapter.handles).toHaveLength(1);
    expect(logs.some((l) => l.includes("server wake retry failed: database is locked"))).toBe(true);
  });
});

describe("owner.lock mixed-version cutover and launchd", () => {
  test("resolveLiveServerSocket uses owner.lock socket_path, falls back to legacySocket for 0.44.1, and returns null when dead", () => {
    const dir = makeTempDir("tt-ol-");
    const paths = serverPaths(dir);
    expect(resolveLiveServerSocket(paths, () => "alive")).toBeNull();

    // 0.44.1 owner.lock without socket_path
    fs.writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, process_started_at: "t1" }));
    expect(resolveLiveServerSocket(paths, () => "alive")).toBe(paths.legacySocket);
    expect(resolveLiveServerSocket(paths, () => "gone")).toBeNull();

    // 0.45.0 owner.lock still starting/binding (explicit socket_path: null must NOT fall back to legacySocket)
    fs.writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, process_started_at: "t1", socket_path: null }));
    expect(readServerOwnerLock(paths.lock)).toEqual({ pid: process.pid, process_started_at: "t1", socket_path: null });
    expect(resolveLiveServerSocket(paths, () => "alive")).toBeNull();

    // 0.45.0 owner.lock with socket_path
    fs.writeFileSync(paths.lock, JSON.stringify({
      pid: process.pid, process_started_at: "t1", socket_path: "/tmp/tt-srv-501/abc.sock"
    }));
    expect(resolveLiveServerSocket(paths, () => "alive")).toBe("/tmp/tt-srv-501/abc.sock");
    expect(resolveLiveServerSocket(paths, () => "unknown")).toBeNull();
  });

  test.skipIf(process.platform === "win32")("tt server status surfaces live socket_path in JSON and text for both 0.45 and 0.44.1 owner locks", async () => {
    const base = makeTempDir("tt-st-");
    const dataDir = path.join(base, "data");
    const stateBase = path.join(base, "state");
    fs.mkdirSync(dataDir, { recursive: true });
    const prevData = process.env.TALKING_STICK_DATA_DIR;
    const prevState = process.env.TT_SERVER_STATE_DIR;
    process.env.TALKING_STICK_DATA_DIR = dataDir;
    process.env.TT_SERVER_STATE_DIR = stateBase;
    cleanups.push(() => {
      if (prevData === undefined) delete process.env.TALKING_STICK_DATA_DIR; else process.env.TALKING_STICK_DATA_DIR = prevData;
      if (prevState === undefined) delete process.env.TT_SERVER_STATE_DIR; else process.env.TT_SERVER_STATE_DIR = prevState;
    });

    const root = prepareServerRoot(dataDir);
    const paths = serverPaths(root.dir);
    const store = new ServerStore(paths.database);
    store.close();

    // Live 0.44.1 lock (no socket_path)
    const releaseLegacy = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: "t1" }, () => "alive");
    cleanups.push(releaseLegacy);

    const capture = async (args: string[]) => {
      let out = "";
      const orig = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
      try {
        await handleServerCommand(parseCommand(["server", ...args]), { liveness: () => "alive" });
      } finally {
        process.stdout.write = orig;
      }
      return out;
    };

    const legacyJson = JSON.parse(await capture(["status", "--json"]));
    expect(legacyJson).toMatchObject({ daemon: "running", socket_path: paths.legacySocket });
    const legacyText = await capture(["status", "--text"]);
    expect(legacyText).toContain(`Socket: ${paths.legacySocket}`);
    releaseLegacy();

    // Live 0.45 lock (explicit socket_path)
    const releaseNew = acquireOwnerLock(paths.lock, {
      pid: process.pid, process_started_at: "t2", socket_path: "/tmp/tt-srv-501/live.sock"
    }, () => "alive");
    cleanups.push(releaseNew);
    const newJson = JSON.parse(await capture(["status", "--json"]));
    expect(newJson).toMatchObject({ daemon: "running", socket_path: "/tmp/tt-srv-501/live.sock" });
  });

  test.skipIf(process.platform === "win32")("startup cleans up stale legacySocket and forgets prior legacy-socket memberships and guards", async () => {
    const base = makeTempDir("tt-cut-");
    const dataDir = path.join(base, "data");
    const roomDir = path.join(base, "room");
    const stateBase = path.join(base, "state");
    const socketDir = path.join(base, "sock");
    for (const dir of [dataDir, roomDir, stateBase, socketDir]) fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(socketDir, 0o700);

    const env = { ...process.env, TT_SERVER_STATE_DIR: stateBase, TT_SERVER_SOCKET_DIR: socketDir };
    const root = prepareServerRoot(dataDir, env);
    const paths = serverPaths(root.dir);

    // Plant a real stale UNIX socket at legacySocket (<stateDir>/intake.sock)
    const staleServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      staleServer.once("error", reject);
      staleServer.listen(paths.legacySocket, () => resolve());
    });
    const legacyCopy = `${paths.legacySocket}.tmp`;
    fs.linkSync(paths.legacySocket, legacyCopy);
    await new Promise<void>((resolve) => staleServer.close(() => resolve()));
    fs.renameSync(legacyCopy, paths.legacySocket);
    expect(fs.lstatSync(paths.legacySocket).isSocket()).toBe(true);

    // Record a gone 0.44.1 generation + managed_room_memberships + released guard under legacySocket
    const service = new TalkingStickService({ dataDir });
    cleanups.push(() => service.close());
    const joined = service.joinPath({
      agent_id: "claude:old",
      context_path: roomDir,
      process_metadata: {
        harness_name: "claude",
        harness_session_id: "harness:old-sess",
        harness_host_id: os.hostname(),
        harness_pid: 999999,
        harness_process_started_at: "old-start",
        session_kind: "harness_cli"
      }
    });
    const oldAddress = `${paths.legacySocket}#oldw@1`;
    const secret = "old-secret";
    recordManagedMembership(service.db, {
      host_id: os.hostname(),
      address: oldAddress,
      secret,
      harness_session_id: "harness:old-sess",
      room_id: joined.room_id,
      agent_id: "claude:old"
    });
    service.db.prepare(`INSERT INTO managed_room_guards
      (host_id, address, token_hash, room_id, agent_id, lease_id, pid, process_started_at)
      VALUES (?, ?, ?, ?, ?, 'stale-lease', 999998, 'guard-start')`)
      .run(os.hostname(), oldAddress, deliveryTokenHash(secret), joined.room_id, "claude:old");

    const store = new ServerStore(paths.database);
    cleanups.push(() => store.close());
    store.addWorker({
      worker_id: "oldw",
      harness: "claude",
      cwd: roomDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, "human:op", new Date().toISOString());
    store.setDesired("oldw", "stopped", "human:op", new Date().toISOString());
    store.recordGeneration({
      worker_id: "oldw",
      generation: 1,
      pid: 999999,
      process_started_at: "old-start",
      pgid: 999999,
      session_id: "old-sess",
      state: "idle",
      started_at: new Date().toISOString(),
      delivery_token_hash: deliveryTokenHash(secret)
    });

    const controller = new AbortController();
    const running = runServer({
      dataDir,
      adapters: {},
      signal: controller.signal,
      tickIntervalMs: 30,
      log: () => {},
      processLiveness: () => "gone",
      service,
      env
    });
    cleanups.push(async () => {
      controller.abort();
      await running.catch(() => {});
    });

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const memberships = service.db.prepare("SELECT COUNT(*) AS n FROM managed_room_memberships").get() as { n: number };
      const guards = service.db.prepare("SELECT COUNT(*) AS n FROM managed_room_guards").get() as { n: number };
      if (!fs.existsSync(paths.legacySocket) && memberships.n === 0 && guards.n === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    expect(fs.existsSync(paths.legacySocket)).toBe(false);
    expect((service.db.prepare("SELECT COUNT(*) AS n FROM managed_room_memberships").get() as { n: number }).n).toBe(0);
    expect((service.db.prepare("SELECT COUNT(*) AS n FROM managed_room_guards").get() as { n: number }).n).toBe(0);

    const sample: IntakeMessage = {
      type: "deliver", worker_id: "oldw", generation: 1, token: secret, batch_token: "b", text: "hi"
    };
    expect(sample.type).toBe("deliver");
  });

  test.skipIf(process.platform === "win32")("multi-restart A -> B -> C preserves A's socket path until its held generation exits, then cleans up and prunes", async () => {
    const base = makeTempDir("tt-abc-");
    const dataDir = path.join(base, "data");
    const roomDir = path.join(base, "room");
    const stateBase = path.join(base, "state");
    const sockA = path.join(base, "sA");
    const sockB = path.join(base, "sB");
    const sockC = path.join(base, "sC");
    for (const dir of [dataDir, roomDir, stateBase, sockA, sockB, sockC]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o700);
    }

    const envFor = (socketDir: string): NodeJS.ProcessEnv => ({
      ...process.env, TT_SERVER_STATE_DIR: stateBase, TT_SERVER_SOCKET_DIR: socketDir
    });
    const root = prepareServerRoot(dataDir, envFor(sockA));
    const paths = serverPaths(root.dir);
    const service = new TalkingStickService({ dataDir });
    cleanups.push(() => service.close());

    // Step 1: Daemon A binds socket A and records a live worker generation under socket A.
    const ctrlA = new AbortController();
    const runA = runServer({
      dataDir, adapters: {}, signal: ctrlA.signal, tickIntervalMs: 30,
      log: () => {}, processLiveness: () => "alive", service, env: envFor(sockA)
    });
    const waitSocket = async () => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const owner = readServerOwnerLock(paths.lock);
        if (typeof owner === "object" && typeof owner.socket_path === "string") return owner.socket_path;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error("timed out waiting for socket_path");
    };
    const pathA = await waitSocket();
    ctrlA.abort();
    await runA;

    const joined = service.joinPath({
      agent_id: "claude:gen1",
      context_path: roomDir,
      process_metadata: {
        harness_name: "claude",
        harness_session_id: "harness:abc-sess",
        harness_host_id: os.hostname(),
        harness_pid: 888881,
        harness_process_started_at: "abc-start",
        session_kind: "harness_cli"
      }
    });
    const secret = "abc-secret";
    const addrA = `${pathA}#wabc@1`;
    recordManagedMembership(service.db, {
      host_id: os.hostname(),
      address: addrA,
      secret,
      harness_session_id: "harness:abc-sess",
      room_id: joined.room_id,
      agent_id: "claude:gen1"
    });
    service.db.prepare(`INSERT INTO managed_room_guards
      (host_id, address, token_hash, room_id, agent_id, lease_id, pid, process_started_at)
      VALUES (?, ?, ?, ?, ?, 'stale-lease', 888882, 'abc-guard')`)
      .run(os.hostname(), addrA, deliveryTokenHash(secret), joined.room_id, "claude:gen1");

    const store = new ServerStore(paths.database);
    cleanups.push(() => store.close());
    store.addWorker({
      worker_id: "wabc",
      harness: "claude",
      cwd: roomDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, "human:op", new Date().toISOString());
    store.setDesired("wabc", "stopped", "human:op", new Date().toISOString());
    store.recordGeneration({
      worker_id: "wabc",
      generation: 1,
      pid: 888881,
      process_started_at: "abc-start",
      pgid: 888881,
      session_id: "abc-sess",
      state: "idle",
      started_at: new Date().toISOString(),
      delivery_token_hash: deliveryTokenHash(secret)
    });

    // Step 2: Daemon B starts on socket B while gen 1 is STILL alive (prior_generation_alive).
    const ctrlB = new AbortController();
    const runB = runServer({
      dataDir, adapters: {}, signal: ctrlB.signal, tickIntervalMs: 30,
      log: () => {}, processLiveness: () => "alive", service, env: envFor(sockB)
    });
    const pathB = await waitSocket();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(readKnownSocketPaths(root.dir)).toContain(pathA);
    expect(readKnownSocketPaths(root.dir)).toContain(pathB);
    ctrlB.abort();
    await runB;

    // Step 3: Daemon C starts on socket C after gen 1 has exited ("gone").
    const ctrlC = new AbortController();
    const runC = runServer({
      dataDir, adapters: {}, signal: ctrlC.signal, tickIntervalMs: 30,
      log: () => {}, processLiveness: () => "gone", service, env: envFor(sockC)
    });
    cleanups.push(async () => {
      ctrlC.abort();
      await runC.catch(() => {});
    });
    const pathC = await waitSocket();

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const memberships = service.db.prepare("SELECT COUNT(*) AS n FROM managed_room_memberships").get() as { n: number };
      const guards = service.db.prepare("SELECT COUNT(*) AS n FROM managed_room_guards").get() as { n: number };
      const known = readKnownSocketPaths(root.dir);
      if (memberships.n === 0 && guards.n === 0 && known.length === 1 && known[0] === pathC) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    expect((service.db.prepare("SELECT COUNT(*) AS n FROM managed_room_memberships").get() as { n: number }).n).toBe(0);
    expect((service.db.prepare("SELECT COUNT(*) AS n FROM managed_room_guards").get() as { n: number }).n).toBe(0);
    expect(readKnownSocketPaths(root.dir)).toEqual([pathC]);
  });

  test("launchAgentPlist omits TT_SERVER_SOCKET_DIR by default and persists it when explicitly set", () => {
    const defaultPlist = launchAgentPlist({
      program: ["/usr/local/bin/tt", "server", "run"],
      dataDir: "/tmp/data",
      logPath: "/tmp/launchd.log",
      stateBase: "/tmp/state"
    });
    expect(defaultPlist).not.toContain("TT_SERVER_SOCKET_DIR");
    expect(parseLaunchAgentPlist(defaultPlist).socketBase).toBeNull();

    const customPlist = launchAgentPlist({
      program: ["/usr/local/bin/tt", "server", "run"],
      dataDir: "/tmp/data",
      logPath: "/tmp/launchd.log",
      stateBase: "/tmp/state",
      socketBase: "/tmp/custom-sock"
    });
    expect(customPlist).toContain("TT_SERVER_SOCKET_DIR");
    expect(parseLaunchAgentPlist(customPlist).socketBase).toBe("/tmp/custom-sock");
  });
});
