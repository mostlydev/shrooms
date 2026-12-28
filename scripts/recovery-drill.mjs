// Run with node --import tsx scripts/recovery-drill.mjs. No provider or existing profile.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const file = fileURLToPath(import.meta.url);
// The parent owns every process it kills. A harness is a real child with an
// IPC protocol stand-in. Its append-only log survives its supervisor. Nothing
// here signals a pid read from a database or touches an installed provider.
const phase = process.argv[2];
if (process.send && phase) {
  assert.equal(process.cwd(), process.env.HOME);
  assert.equal(path.basename(process.cwd()).startsWith("recovery-"), true);
  assert.equal(process.env.TALKING_STICK_DATA_DIR, path.join(process.cwd(), "rooms"));
  process.on("disconnect", () => process.exit(1));
  setTimeout(() => process.exit(2), 30000).unref();
  await fixture(process.env.HOME, phase);
} else {
  const scenarios = ["before-ack", "active", "cold", "model", "restart", "bootstrap", "unsupported", "missing"];
  if (phase) assert.ok(scenarios.includes(phase), "Unknown scenario: " + phase);
  for (const scenario of phase ? [phase] : scenarios) {
    console.log("scenario", scenario);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "recovery-")));
    const env = {
      SCENARIO: scenario,
      PATH: process.env.PATH,
      HOME: root,
      TALKING_STICK_DATA_DIR: path.join(root, "rooms"),
      TT_SERVER_STATE_DIR: path.join(root, "server"),
      TALKING_STICK_DISABLE_SKILL_SYNC: "1",
    };
    const children = new Set();
    const stop = async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    };
    async function run(step) {
      const start = performance.now();
      const child = fork(file, [step], { env, cwd: root, execArgv: ["--import", import.meta.resolve("tsx")] });
      children.add(child);
      const msg = await Promise.race([
        once(child, "message").then(([m]) => m),
        once(child, "exit").then(([code]) => {
          throw new Error(step + " exited " + code);
        }),
      ]);
      console.log(step, Math.round(performance.now() - start) + "ms", msg);
      return child;
    }
    try {
      // Kill after the named milestone, never after an estimated sleep.
      const portal = await run("portal");
      await stop(await run("initial"));
      await stop(portal);
      if (scenario === "before-ack") await stop(await run("resume"));
      const replacement = await run("portal");
      await stop(await run("recover"));
      await stop(replacement);
    } finally {
      await Promise.all([...children].map(stop));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}
async function fixture(root, mode) {
  const scenario = process.env.SCENARIO;
  const { requestWorkerModelChange } = await import("../src/server/worker-model.ts");
  const { readServerWorkers } = await import("../src/server/snapshot.ts");
  const { ServerStore, serverDatabasePath } = await import("../src/server/state.ts");
  const { prepareServerRoot } = await import("../src/server/root.ts");
  const { serverPaths, systemProcessLiveness } = await import("../src/server/run.ts");
  const { Server, acquireOwnerLock } = await import("../src/server/daemon.ts");
  const { FakeHandle, FakeAdapter } = await import("../tests/fixtures/server-fake.ts");
  const { startIntakeServer } = await import("../src/server/intake.ts");
  const { getCurrentProcessStartedAt, createSystemProcessInspector } = await import("../src/process-utils.ts");
  const { createRoomBridge } = await import("../src/server/room-bridge.ts");
  const {
    TalkingStickService,
    TalkingStickCommands,
    writeCliSessions,
    resolveCliSessionPath,
    createSystemNativeWakeTransport,
  } = await import("../src/index.ts");
  const dataDir = process.env.TALKING_STICK_DATA_DIR;
  if (mode === "portal") {
    const { createPortalServer } = await import("../src/portal/server.ts");
    const { resolveBuiltinThemeByName } = await import("../src/portal/theme.ts");
    const portal = await createPortalServer({
      dataDir,
      theme: resolveBuiltinThemeByName("orrery"),
      updater: null,
    });
    const res = await fetch(portal.url);
    assert.equal(res.status, 200);
    process.send({ portal: process.pid, http: res.status });
    return;
  }
  // Each replacement must take over the previous process’s real stale lock.
  const stateDir = prepareServerRoot(dataDir).dir;
  const paths = serverPaths(stateDir);
  const socketPath = path.join(root, "intake.sock");
  const live = systemProcessLiveness();
  const { currentHostBootId } = await import("../src/process-utils.ts");
  acquireOwnerLock(
    paths.lock,
    {
      pid: process.pid,
      process_started_at: getCurrentProcessStartedAt(),
      socket_path: socketPath,
      boot_id: currentHostBootId?.() ?? undefined,
    },
    live,
  );
  const store = new ServerStore(serverDatabasePath(stateDir));
  const host = os.hostname();
  const service = new TalkingStickService({
    dataDir,
    hostId: host,
    nativeWakeTransport: createSystemNativeWakeTransport(),
  });
  const cwd = path.join(root, "project");
  const agent_id = "claude:trial";
  const op = "human:operator:chat:1";
  const session = "original";
  // Boot identity is simulated only on the cold run. This makes the old
  // generation appear alive to exercise pid reuse without any host changes.
  const cold = scenario === "cold";
  const first = mode === "initial";
  const interrupted = ["before-ack", "active", "bootstrap"].includes(scenario);
  if (first) {
    fs.mkdirSync(cwd);
    service.joinPath({
      agent_id: op,
      context_path: cwd,
      process_metadata: {
        host_id: host,
        pid: process.ppid,
        process_started_at: createSystemProcessInspector().inspect(process.ppid).startTime,
        session_kind: "human_chat",
        display_name: "operator",
      },
    });
    for (const worker_id of ["trial", "stopped"]) {
      store.addWorker(
        { worker_id, harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] },
        op,
        new Date().toISOString(),
      );
    }
    store.setDesired("stopped", "stopped", op, new Date().toISOString());
  }
  const room_id = service.peekRoomForPath({ context_path: cwd }).room.room_id;
  const adapter = new FakeAdapter();
  let handle;
  let proc;
  let envelope;
  const starts = [];
  if (!first && scenario === "unsupported") adapter.caps.resume = false;
  const log = path.join(root, "effect");
  const writes = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  adapter.start = async (spec, generation, onSpawn) => {
    starts.push([spec.worker_id, spec.resume_session_id]);
    assert.equal(spec.worker_id, "trial");
    assert.equal(spec.resume_session_id, first ? undefined : session);
    if (scenario === "missing" && !first) throw new Error("fixture session missing");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
 process.on("disconnect",()=>process.exit(0));
 process.on("message",({id})=>{require("node:fs").appendFileSync("effect",id+"\\n");process.send("read")});
 process.send("ready");
 `,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    proc = child;
    await once(child, "message");
    handle = new FakeHandle(spec, generation, child.pid);
    handle.processStartedAt = createSystemProcessInspector().inspect(child.pid).startTime;
    onSpawn(handle);
    handle.setModel = async () => {
      assert.equal(scenario, "model");
      assert.ok(first);
      assert.equal(JSON.parse(store.worker("trial").model_change_json).status, "applying");
      process.send({ midModel: JSON.parse(store.worker("trial").model_change_json).status });
      return new Promise(() => {});
    };
    if (mode === "resume") {
      process.send({ daemon: process.pid, generation, child: child.pid, session: spec.resume_session_id });
      await new Promise(() => {});
    }
    handle.submit = async (input) => {
      envelope = input;
      child.send({ id: input.input_id });
      await once(child, "message");
      if (first && scenario !== "active") {
        assert.equal(store.input(input.input_id).state, "dispatching");
        process.send({ daemon: process.pid, generation, child: child.pid, dispatches: writes().length });
        return new Promise(() => {});
      }
      return "accepted";
    };
    return handle;
  };
  const server = new Server({
    store,
    ...(cold
      ? { hostBootId: first ? "22222222-1111-4111-8111-111111111111" : "33333333-1111-4111-8111-111111111111" }
      : {}),
    bootstrap: scenario === "bootstrap",
    adapters: { claude: adapter },
    bridge: createRoomBridge(service, { dataDir }),
    socketPath,
    processLiveness: cold && !first ? () => "alive" : live,
  });
  await startIntakeServer(socketPath, (msg) => server.acceptIntake(msg));
  server.reconcileStartup();
  await server.tick();
  if (mode === "resume") return;
  if (!first && ["bootstrap", "unsupported", "missing"].includes(scenario)) {
    const reason = store.worker("trial").hold_reason;
    assert.equal(reason, scenario === "bootstrap" ? "bootstrap_failed" : "resume_failed");
    assert.equal(writes().length, scenario === "bootstrap" ? 1 : 0);
    assert.equal(handle, undefined);
    assert.deepEqual(starts, scenario === "missing" ? [["trial", session]] : []);
    process.send({ reason, dispatches: writes().length });
    return;
  }
  assert.deepEqual(starts, [["trial", first ? undefined : session]]);
  assert.ok(handle, "No live handle: " + store.worker("trial").hold_reason);
  assert.equal(store.liveGenerations().length, 1);
  assert.equal(store.worker("stopped").desired, "stopped");
  if (!first && cold) assert.equal(JSON.parse(store.generation("trial", 1).exit_json).reason, "host_rebooted");
  if (first) {
    handle.emit({ type: "session", session_id: session });
    if (scenario === "bootstrap") {
      await server.tick();
      return;
    }
    const identity = {
      agent_id,
      process_metadata: {
        host_id: host,
        pid: handle.pid,
        process_started_at: handle.processStartedAt,
        session_kind: "harness_cli",
        display_name: "trial",
        harness_name: "claude",
        harness_session_id: "harness:" + session,
        harness_host_id: host,
        harness_pid: handle.pid,
        harness_process_started_at: handle.processStartedAt,
      },
    };
    const join = service.joinPath({ ...identity, context_path: cwd, recover: true });
    new TalkingStickCommands(service).registerNativeWakeEndpoints(identity, {
      room_id,
      env: handle.spec.server_env,
      host_id: host,
    });
    writeCliSessions(resolveCliSessionPath({ dataDir }), [
      {
        agent_id,
        room_id,
        canonical_path: cwd,
        workspace_root: cwd,
        recovery_credential: join.recovery_credential,
        updated_at: new Date().toISOString(),
      },
    ]);
    if (scenario === "model") {
      const now = new Date().toISOString();
      store.updateGeneration("trial", 1, { thread_model: "first", thread_model_source: "observed" });
      store.updateWorkerModelCatalog("trial", {
        models: [
          { id: "first", label: "First", applies_live: true },
          { id: "second", label: "Second", applies_live: true },
        ],
        default_model: "first",
        capabilities: { timing: "when_idle", refresh_mode: "live", effort: "unsupported", reset: "native" },
        fetched_at: now,
      });
      const fence = readServerWorkers(store.db).find((w) => w.worker_id === "trial").model.fence;
      requestWorkerModelChange(store, {
        worker_id: "trial",
        mode: "next_turn",
        model: "second",
        actor: op,
        request_id: "fixture-model",
        fence,
        at: now,
      });
      await server.tick();
      return;
    }
    if (scenario === "restart") store.requestRestart("trial", false, op, new Date().toISOString());
    if (!interrupted) {
      process.send({
        daemon: process.pid,
        session: handle.sessionId(),
        restart: store.worker("trial").restart_next,
      });
      return;
    }
  } else {
    await server.tick();
    if (scenario === "model")
      assert.equal(JSON.parse(store.worker("trial").model_change_json).status, "failed");
    if (interrupted) assert.equal(store.input(writes()[0]).state, "uncertain");
    assert.equal(store.latestGeneration("stopped")?.generation, undefined);
    assert.equal(store.worker("stopped").desired, "stopped");
    assert.equal(store.latestGeneration("trial").session_id, session);
    assert.equal(service.getRoomState({ room_id }).room.owner, null);
    assert.equal(
      service.findMembersForSession({ harness_name: "claude", harness_session_id: "harness:" + session })
        .length,
      1,
    );
    assert.equal(
      service.db.prepare("SELECT address FROM member_wake_endpoints WHERE agent_id=?").get(agent_id)?.address,
      handle.spec.server_env.TT_SERVER_ENDPOINT,
    );
    assert.equal(
      server.acceptIntake({ worker_id: "trial", generation: 1, token: "stale" }).error,
      "stale_generation",
    );
    await service.flushServerWakes(socketPath);
    assert.equal(writes().length, Number(interrupted));
  }
  await service.sendMessageAndWake({
    room_id,
    agent_id: op,
    to_agent_id: agent_id,
    body: first ? "original work" : "new work",
  });
  await service.flushWakes();
  if (first && scenario !== "active") return;
  for (let i = 0; i < 150 && (!envelope || store.input(envelope.input_id)?.state !== "accepted"); i++)
    await delay(20);
  assert.equal(store.input(envelope.input_id)?.state, "accepted");
  handle.emit({ type: "turn_started", native_turn_id: "fixture-turn", input_id: envelope.input_id });
  if (first) {
    assert.equal(store.latestGeneration("trial").state, "busy");
    const exited = once(proc, "exit");
    proc.kill("SIGKILL");
    await exited;
    process.send({ midTurn: true, childKilled: true });
    return;
  }
  assert.match(envelope.text, /new work/);
  assert.doesNotMatch(envelope.text, /original work/);
  assert.equal(writes().length, Number(interrupted) + 1);
  assert.equal(new Set(writes()).size, writes().length);
  const token = /tt ack (\S+)/.exec(envelope.text)[1];
  assert.equal(
    service.acknowledgeNativeDelivery({
      agent_id,
      token,
      harness_session_id: "harness:" + session,
      host_id: host,
    }).status,
    "acknowledged",
  );
  const reply = service.sendMessage({ agent_id, room_id, to_agent_id: op, body: "recovered reply" });
  assert.ok(reply.event_seq > 0);
  handle.emit({ type: "turn_completed", native_turn_id: "fixture-turn", outcome: "success" });
  assert.equal(store.input(envelope.input_id).state, "completed");
  process.send({
    daemon: process.pid,
    generation: handle.generation,
    session: handle.sessionId(),
    dispatches: writes().length,
    reply: reply.event_seq,
  });
}
