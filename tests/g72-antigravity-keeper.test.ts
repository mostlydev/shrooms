import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import {
  antigravitySidecarManifestPath,
  deliverAntigravityApp,
  formatAntigravityKeeperHint,
  inspectAntigravityKeeperSetup,
  installAntigravitySidecarManifest,
  pingAntigravitySidecar,
  sendAntigravityRegistrationChallenge,
  startAntigravitySidecar,
  type AgentApiRunner,
  type AntigravitySidecarHandle
} from "../src/antigravity-sidecar.js";
import { openDatabase, wrapAntigravitySandboxError } from "../src/db.js";
import { classifyAntigravitySurface, deriveHarnessCliIdentity } from "../src/identity.js";
import { renderKeeperApprovalPage } from "../src/keeper-approval-page.js";
import { keeperOpenChoices, keeperOpenLines, openKeeperSession, planKeeperOpen } from "../src/keeper-open.js";
import { createSystemNativeWakeTransport, detectVisitorReturnAddress } from "../src/native-wake.js";
import type { ProcessInspection, ProcessInspector } from "../src/process-utils.js";
import { TalkingStickService } from "../src/service.js";

const tempDirs: string[] = [];
const handles: AntigravitySidecarHandle[] = [];

function makeTempDir(prefix = "shrooms-g72-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeInspector(entries: Record<number, ProcessInspection | null>): ProcessInspector {
  return {
    inspect(pid: number) {
      return entries[pid] ?? null;
    }
  };
}

afterEach(async () => {
  while (handles.length) {
    await handles.pop()!.close().catch(() => {});
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("G72 Antigravity Desktop keeper", () => {
  it("classifies Antigravity Desktop vs IDE vs CLI vs managed and rejects non-Desktop contexts", () => {
    const desktopInspector = makeInspector({
      200: { pid: 200, ppid: 100, startTime: "2027-01-01T10:00:00Z", command: "/bin/zsh -c rooms" },
      100: {
        pid: 100,
        ppid: 1,
        startTime: "2027-01-01T09:00:00Z",
        command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir antigravity --enable_sidecars"
      }
    });
    const ideInspector = makeInspector({
      201: { pid: 201, ppid: 101, startTime: "2027-01-01T10:00:00Z", command: "/bin/zsh" },
      101: {
        pid: 101,
        ppid: 1,
        startTime: "2027-01-01T09:00:00Z",
        command: "/Applications/Antigravity IDE.app/Contents/Resources/bin/language_server --app_data_dir antigravity-ide"
      }
    });
    const cliInspector = makeInspector({
      202: { pid: 202, ppid: 102, startTime: "2027-01-01T10:00:00Z", command: "/bin/zsh" },
      102: { pid: 102, ppid: 1, startTime: "2027-01-01T09:00:00Z", command: "/Users/test/.local/bin/agy --app_data_dir antigravity-cli" }
    });
    const unknownInspector = makeInspector({
      203: { pid: 203, ppid: 1, startTime: "2027-01-01T10:00:00Z", command: "/bin/zsh" }
    });
    const shellArgvSpoofInspector = makeInspector({
      204: { pid: 204, ppid: 1, startTime: "2027-01-01T10:00:00Z", command: "/bin/zsh -c echo /Applications/Antigravity.app/Contents/MacOS/Antigravity" }
    });
    const nestedAgyUnderDesktopInspector = makeInspector({
      205: { pid: 205, ppid: 105, startTime: "2027-01-01T10:00:00Z", command: "/bin/zsh -c rooms" },
      105: { pid: 105, ppid: 100, startTime: "2027-01-01T09:30:00Z", command: "/Users/test/.local/bin/agy acp" },
      100: {
        pid: 100,
        ppid: 1,
        startTime: "2027-01-01T09:00:00Z",
        command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir antigravity --enable_sidecars"
      }
    });

    assert.equal(classifyAntigravitySurface({}, 200, desktopInspector), "desktop");
    assert.equal(classifyAntigravitySurface({}, 201, ideInspector), "ide");
    assert.equal(classifyAntigravitySurface({}, 202, cliInspector), "cli");
    assert.equal(classifyAntigravitySurface({}, 203, unknownInspector), "unknown");
    assert.equal(classifyAntigravitySurface({}, 204, shellArgvSpoofInspector), "unknown");
    assert.equal(classifyAntigravitySurface({}, 205, nestedAgyUnderDesktopInspector), "cli");
    assert.equal(
      classifyAntigravitySurface({ TT_SERVER_ENDPOINT: "/tmp/s.sock", TT_SERVER_TOKEN: "tok" }, 200, desktopInspector),
      "managed"
    );

    const convId = "11111111-2222-3333-4444-555555555555";
    const meta = {
      harness_session_id: `harness:${convId}`,
      host_id: "test-host",
      harness_host_id: "test-host",
      harness_pid: 100,
      harness_process_started_at: "2027-01-01T09:00:00Z"
    };

    // Valid Desktop conversation ID succeeds.
    const desktopAddr = detectVisitorReturnAddress(
      { ANTIGRAVITY_CONVERSATION_ID: convId },
      { agent_id: "agy:desktop1", process_metadata: meta },
      { parentPid: 200, inspector: desktopInspector }
    );
    assert.equal(desktopAddr?.transport, "antigravity_app");
    assert.equal(desktopAddr?.address, convId);

    // TRAJECTORY_ID alone or ANTIGRAVITY_AGENT alone must NEVER qualify.
    assert.equal(
      detectVisitorReturnAddress(
        { ANTIGRAVITY_TRAJECTORY_ID: convId, ANTIGRAVITY_AGENT: "1" },
        { agent_id: "agy:desktop1", process_metadata: meta },
        { parentPid: 200, inspector: desktopInspector }
      ),
      undefined
    );

    // IDE, CLI, managed, and unknown surfaces must be rejected even with ANTIGRAVITY_CONVERSATION_ID.
    assert.equal(
      detectVisitorReturnAddress(
        { ANTIGRAVITY_CONVERSATION_ID: convId },
        { agent_id: "agy:desktop1", process_metadata: meta },
        { parentPid: 201, inspector: ideInspector }
      ),
      undefined
    );
    assert.equal(
      detectVisitorReturnAddress(
        { ANTIGRAVITY_CONVERSATION_ID: convId },
        { agent_id: "agy:desktop1", process_metadata: meta },
        { parentPid: 202, inspector: cliInspector }
      ),
      undefined
    );
    assert.equal(
      detectVisitorReturnAddress(
        { ANTIGRAVITY_CONVERSATION_ID: convId, TT_SERVER_ENDPOINT: "/tmp/s.sock", TT_SERVER_TOKEN: "tok" },
        { agent_id: "agy:desktop1", process_metadata: meta },
        { parentPid: 200, inspector: desktopInspector }
      ),
      undefined
    );
    assert.equal(
      detectVisitorReturnAddress(
        { ANTIGRAVITY_CONVERSATION_ID: convId },
        { agent_id: "agy:desktop1", process_metadata: meta },
        { parentPid: 203, inspector: unknownInspector }
      ),
      undefined
    );
  });

  it("enforces sidecar isolation: per-instance sockets, stale-instance rejection, challenge recheck, and fixed content-free hints", async () => {
    const dataDir = makeTempDir();
    const db = openDatabase({ dataDir });
    db.close();

    const calls: string[][] = [];
    let onMetadata: (() => void) | null = null;
    const fakeAgentApi: AgentApiRunner = async (args) => {
      calls.push(args);
      if (args[0] === "get-conversation-metadata") {
        onMetadata?.();
        return { ok: true, stdout: '{"id":"conv-1"}', stderr: "", exitCode: 0 };
      }
      return { ok: true, stdout: '{"ok":true}', stderr: "", exitCode: 0 };
    };

    // Start two sidecars: B must not break when A closes.
    const a = await startAntigravitySidecar({ dataDir, hostId: "host-1", agentapi: fakeAgentApi });
    handles.push(a);
    const b = await startAntigravitySidecar({ dataDir, hostId: "host-1", agentapi: fakeAgentApi });
    handles.push(b);
    assert.notEqual(a.socketPath, b.socketPath);

    await a.close();
    const pingB = await pingAntigravitySidecar(dataDir);
    assert.equal(pingB.live, true);
    if (pingB.live) assert.equal(pingB.instanceId, b.instanceId);

    // Stale descriptor pointing at B's socket with A's instance_id must fail BEFORE calling agentapi.
    const descPath = b.descriptorPath;
    const rawDesc = JSON.parse(fs.readFileSync(descPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(descPath, JSON.stringify({ ...rawDesc, instance_id: a.instanceId }), { mode: 0o600 });
    const staleRes = await deliverAntigravityApp(dataDir, { alias: "desk", inbox_id: "missing" });
    assert.equal(staleRes.outcome, "failed");
    assert.equal(staleRes.error, "antigravity_sidecar_restarted");
    assert.equal(calls.length, 0);

    // Restore valid descriptor for B.
    fs.writeFileSync(descPath, JSON.stringify(rawDesc), { mode: 0o600 });

    // Challenge deleted during get-conversation-metadata must NOT send send-message.
    const service = new TalkingStickService({
      dataDir,
      hostId: "host-1",
      processLivenessChecker: () => "alive",
      antigravitySidecarChecker: () => ({ live: true, manifestInstalled: true, enabledInConfig: true })
    });
    try {
      const convId = "conv-challenge-race";
      const ch = service.createAntigravityKeeperChallenge({
        alias: "desk",
        agent_id: "agy:desk0001",
        endpoint: {
          transport: "antigravity_app",
          address: convId,
          secret: null,
          harness_session_id: `harness:${convId}`,
          host_id: "host-1",
          pid: 500,
          process_started_at: "2027-01-01T10:00:00Z"
        }
      });
      assert.equal(ch.already_registered, false);
      if (ch.already_registered) return;

      onMetadata = () => {
        const wdb = openDatabase({ dataDir });
        wdb.prepare("DELETE FROM keeper_registration_challenges WHERE challenge_id = ?").run(ch.challenge_id);
        wdb.close();
      };
      const chRes = await sendAntigravityRegistrationChallenge(dataDir, {
        challenge_id: ch.challenge_id,
        conversation_id: convId
      });
      assert.equal(chRes.outcome, "failed");
      assert.equal(chRes.error, "challenge_not_found");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]![0], "get-conversation-metadata");
    } finally {
      service.close();
    }
  });

  it("completes full Desktop keeper lifecycle: challenge registration, sibling isolation, blocker/reply delivery, offline catch-up, and revocation", async () => {
    const dataDir = makeTempDir();
    const roomDir = makeTempDir("shrooms-g72-room-");
    let nowMs = Date.parse("2027-01-01T12:00:00.000Z");
    let desktopAlive = true;
    let sidecarLive = true;

    const sentMessages: Array<{ args: string[]; text: string }> = [];
    const fakeAgentApi: AgentApiRunner = async (args) => {
      if (args[0] === "send-message") {
        // Verify --as-user is NEVER passed.
        assert.ok(!args.includes("--as-user"), "must never pass --as-user");
        sentMessages.push({ args, text: args[args.length - 1]! });
      }
      return { ok: true, stdout: '{"ok":true}', stderr: "", exitCode: 0 };
    };

    const service = new TalkingStickService({
      dataDir,
      hostId: "host-1",
      now: () => new Date(nowMs),
      processLivenessChecker: (meta) => (desktopAlive && meta.pid === 777 ? "alive" : "gone"),
      nativeWakeTransport: createSystemNativeWakeTransport({ data_dir: dataDir }),
      antigravitySidecarChecker: () => ({ live: sidecarLive, manifestInstalled: true, enabledInConfig: true })
    });

    const sidecar = await startAntigravitySidecar({
      dataDir,
      hostId: "host-1",
      now: () => new Date(nowMs),
      agentapi: fakeAgentApi
    });
    handles.push(sidecar);

    try {
      const convA = "aaaa1111-2222-3333-4444-555555555555";
      const convB = "bbbb1111-2222-3333-4444-555555555555";
      const endpointA = {
        transport: "antigravity_app" as const,
        address: convA,
        secret: null,
        harness_session_id: `harness:${convA}`,
        host_id: "host-1",
        pid: 777,
        process_started_at: "2027-01-01T10:00:00Z"
      };
      const metaA = {
        host_id: "host-1",
        pid: 777,
        process_started_at: "2027-01-01T10:00:00Z",
        harness_name: "antigravity",
        harness_session_id: `harness:${convA}`,
        harness_host_id: "host-1",
        harness_pid: 777,
        harness_process_started_at: "2027-01-01T10:00:00Z"
      };
      const metaB = {
        ...metaA,
        harness_session_id: `harness:${convB}`
      };

      // Mismatched address vs harness_session_id is rejected.
      assert.throws(
        () =>
          service.createAntigravityKeeperChallenge({
            alias: "agydesk",
            agent_id: "agy:chat-a",
            endpoint: { ...endpointA, address: convB }
          }),
        /verified native session/
      );

      // Direct registerKeeper without challenge verification is refused.
      assert.throws(
        () => service.registerKeeper({ alias: "agydesk", agent_id: "agy:chat-a", endpoint: endpointA }),
        /round-trip verification/
      );

      // Step 1: create & deliver challenge via sidecar.
      const challenge = service.createAntigravityKeeperChallenge({
        alias: "agydesk",
        agent_id: "agy:chat-a",
        endpoint: endpointA
      });
      assert.equal(challenge.already_registered, false);
      if (challenge.already_registered) return;

      const deliveredChallenge = await sendAntigravityRegistrationChallenge(dataDir, {
        challenge_id: challenge.challenge_id,
        conversation_id: convA
      });
      assert.equal(deliveredChallenge.outcome, "queued");
      assert.equal(sentMessages.length, 1);
      const codeMatch = /--verify ([a-f0-9]+)/.exec(sentMessages[0]!.text);
      assert.ok(codeMatch, "challenge message should contain verification code");
      const code = codeMatch![1]!;

      // Sibling chat B cannot verify chat A's code.
      assert.throws(
        () =>
          service.verifyAntigravityKeeperChallenge({
            alias: "agydesk",
            agent_id: "agy:chat-b",
            endpoint: { ...endpointA, address: convB, harness_session_id: `harness:${convB}` },
            code
          }),
        /invalid, expired, or does not match/
      );

      // Step 2: chat A verifies code and registers.
      const registered = service.verifyAntigravityKeeperChallenge({
        alias: "agydesk",
        agent_id: "agy:chat-a",
        endpoint: endpointA,
        code
      });
      assert.equal(registered.alias, "agydesk");
      assert.equal(registered.transport, "antigravity_app");
      assert.equal(registered.reachable, true);
      assert.equal(registered.delivery_state, "reachable");

      // Reusing the one-time code fails.
      assert.throws(
        () =>
          service.verifyAntigravityKeeperChallenge({
            alias: "agydesk",
            agent_id: "agy:chat-a",
            endpoint: endpointA,
            code
          }),
        /invalid, expired, or does not match/
      );

      // Join a disposable room as a worker and designate agydesk as keeper.
      const joined = service.joinPath({
        context_path: roomDir,
        agent_id: "claude:worker1",
        process_metadata: { host_id: "host-1", pid: 888, process_started_at: "2027-01-01T10:00:00Z" }
      });
      const roomId = joined.room_id;
      service.setRoomKeeper({
        room_id: roomId,
        alias: "agydesk",
        agent_id: "human:operator"
      });

      // Raise a blocker with private body: sidecar MUST send ONLY the fixed content-free hint.
      sentMessages.length = 0;
      service.addBlocker({
        room_id: roomId,
        agent_id: "claude:worker1",
        body: "SECRET_BLOCKER_PAYLOAD_MUST_NOT_APPEAR_IN_ARGV"
      });
      await service.flushWakes(roomId, "agy:chat-a");
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0]!.text, formatAntigravityKeeperHint("agydesk"));
      assert.ok(!sentMessages[0]!.text.includes("SECRET_BLOCKER_PAYLOAD"));

      // Sibling chat B cannot read A's inbox or unregister A.
      assert.throws(
        () => service.keeperInboxCatchUp({ agent_id: "agy:chat-b", process_metadata: metaB }),
        /keeper inbox|registered/i
      );
      assert.throws(
        () =>
          service.unregisterKeeper({
            alias: "agydesk",
            agent_id: "agy:chat-b",
            harness_session_id: `harness:${convB}`,
            host_id: "host-1"
          }),
        /Only the registered session or operator/
      );

      // Chat A reads its durable inbox and acknowledges the blocker delivery.
      const inbox = service.keeperInboxCatchUp({ agent_id: "agy:chat-a", process_metadata: metaA });
      assert.equal(inbox.items.length, 1);
      const token = inbox.items[0]!.token;

      // Sibling chat B cannot ACK chat A's token.
      assert.throws(
        () => service.acknowledgeNativeDelivery({
          agent_id: "agy:chat-b",
          token,
          harness_session_id: metaB.harness_session_id,
          host_id: metaB.host_id
        }),
        /token/
      );

      const acked = service.acknowledgeNativeDelivery({
        agent_id: "agy:chat-a",
        token,
        harness_session_id: metaA.harness_session_id,
        host_id: metaA.host_id
      });
      assert.equal(acked.status, "acknowledged");

      // Offline catch-up: stop sidecar, report catch_up_only (never reachable), yet chat A can still read AND ACK offline.
      await sidecar.close();
      sidecarLive = false;
      const listed = service.listKeepers();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.reachable, false);
      assert.equal(listed[0]!.delivery_state, "catch_up_only");

      service.addBlocker({
        room_id: joined.room_id,
        agent_id: "claude:worker1",
        body: "Second blocker while sidecar offline (acked before reconnect)"
      });
      service.addBlocker({
        room_id: joined.room_id,
        agent_id: "claude:worker1",
        body: "Third blocker while sidecar offline (unacked until reconnect)"
      });
      await service.flushWakes(roomId, "agy:chat-a");
      const catchUp = service.keeperInboxCatchUp({ agent_id: "agy:chat-a", process_metadata: metaA });
      assert.equal(catchUp.items.length, 2);

      // Subsequent commands from nested agy acp or TRAJECTORY_ID-only shell are rejected even with matching conversation ID.
      const nestedCliMeta = { ...metaA, harness_surface: "cli", exact_conversation_id: true };
      const trajOnlyMeta = { ...metaA, harness_surface: "desktop", exact_conversation_id: false };
      assert.throws(() => service.keeperInboxCatchUp({ agent_id: "agy:chat-a", process_metadata: nestedCliMeta }), /keeper inbox|registered/i);
      assert.throws(() => service.keeperInboxCatchUp({ agent_id: "agy:chat-a", process_metadata: trajOnlyMeta }), /keeper inbox|registered/i);
      assert.throws(
        () => service.acknowledgeNativeDelivery({
          agent_id: "agy:chat-a",
          token: catchUp.items[0]!.token,
          harness_session_id: metaA.harness_session_id,
          host_id: metaA.host_id,
          process_metadata: nestedCliMeta
        }),
        /token/
      );
      assert.throws(
        () => service.unregisterKeeper({
          alias: "agydesk",
          agent_id: "agy:chat-a",
          harness_session_id: metaA.harness_session_id,
          host_id: metaA.host_id,
          process_metadata: trajOnlyMeta
        }),
        /Only the registered session/
      );

      // ACK the first offline blocker BEFORE reconnect; leave the second unacked.
      const offlineAck = service.acknowledgeNativeDelivery({
        agent_id: "agy:chat-a",
        token: catchUp.items[0]!.token,
        harness_session_id: metaA.harness_session_id,
        host_id: metaA.host_id,
        process_metadata: metaA
      });
      assert.equal(offlineAck.status, "acknowledged");

      // Restart sidecar and flushWakes: acked item must NOT send, unacked item MUST send exactly 1 hint.
      sentMessages.length = 0;
      const restartedForFlush = await startAntigravitySidecar({
        dataDir,
        hostId: "host-1",
        now: () => new Date(nowMs),
        agentapi: fakeAgentApi
      });
      handles.push(restartedForFlush);
      sidecarLive = true;
      await service.flushWakes(undefined, "agy:chat-a");
      assert.equal(sentMessages.length, 1);

      // Re-sending an already dispatched challenge after sidecar restart must NOT replay send-message.
      sentMessages.length = 0;
      const replayChallenge = await sendAntigravityRegistrationChallenge(dataDir, {
        challenge_id: challenge.challenge_id,
        conversation_id: convA
      });
      assert.equal(replayChallenge.outcome, "failed");
      assert.equal(sentMessages.length, 0);

      // Revocation: unregistering stops all future notifications.
      assert.equal(
        service.unregisterKeeper({
          alias: "agydesk",
          agent_id: "agy:chat-a",
          harness_session_id: `harness:${convA}`,
          host_id: "host-1",
          process_metadata: metaA
        }),
        true
      );
      const afterRevoke = await deliverAntigravityApp(dataDir, { alias: "agydesk", inbox_id: "any" });
      assert.equal(afterRevoke.outcome, "failed");
      assert.equal(afterRevoke.error, "keeper_not_found");
    } finally {
      service.close();
    }
  });

  it("enables Antigravity Desktop in keeper open, approval page, and manifest setup without touching config.json", async () => {
    const choices = keeperOpenChoices("darwin");
    const agyChoice = choices.find((c) => c.args.harness === "antigravity");
    assert.ok(agyChoice);
    assert.equal(agyChoice!.enabled, true);
    assert.equal(agyChoice!.label, "Antigravity Desktop");

    const dataDir = makeTempDir();
    const homeDir = makeTempDir("shrooms-g72-home-");
    const plan = planKeeperOpen({
      alias: "desk",
      harness: "antigravity",
      dataDir,
      homeDir,
      aliasTaken: () => false,
      roomCovers: () => false
    });
    const outcome = await openKeeperSession(plan);
    assert.equal(outcome.opened, false);
    const lines = keeperOpenLines(plan, outcome).join("\n");
    assert.match(lines, /setup-antigravity/);
    assert.match(lines, /Automations/);

    // Setup writes sidecar.json only and never creates or touches config.json.
    const installed = installAntigravitySidecarManifest({
      command: "/usr/local/bin/rooms",
      args: ["antigravity-sidecar"],
      dataDir,
      homeDir
    });
    assert.equal(installed.path, antigravitySidecarManifestPath(homeDir));
    assert.equal(fs.existsSync(installed.path), true);
    assert.equal(fs.existsSync(path.join(homeDir, ".gemini", "config", "config.json")), false);

    // Approval page renders Antigravity Desktop honestly.
    const html = renderKeeperApprovalPage(
      {
        caller: { alias: "desk", agent_id: "agy:desk0001", transport: "antigravity_app", pid: 777 },
        rooms: [{ room_id: "r1", canonical_path: "/tmp/room" }]
      },
      { route: "/approve", token: "tok", styleNonce: "nonce" }
    );
    assert.match(html, /Antigravity Desktop/);

    // Sandbox error wrapping handles EACCES, SQLITE_CANTOPEN, and SQLITE_READONLY under Antigravity.
    const prevConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
    process.env.ANTIGRAVITY_CONVERSATION_ID = "conv-sandbox-test";
    try {
      const cantOpen = wrapAntigravitySandboxError(
        Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" }),
        "/Users/example/.local/share/talking-stick/rooms.sqlite"
      );
      assert.match(cantOpen.message, /Antigravity's sandbox blocked access to the rooms store/);
      assert.match(cantOpen.message, /rooms\.sqlite/);

      const readOnly = wrapAntigravitySandboxError(
        Object.assign(new Error("attempt to write a readonly database"), { code: "SQLITE_READONLY" }),
        "/Users/example/.local/share/talking-stick/rooms.sqlite"
      );
      assert.match(readOnly.message, /Antigravity's sandbox blocked access to the rooms store/);
    } finally {
      if (prevConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
      else process.env.ANTIGRAVITY_CONVERSATION_ID = prevConv;
    }
  });

  it("blocks unverified approval bypass, drops unregistered Desktop askRoom return_address, and reports honest overdue keeper_reachable", async () => {
    const dataDir = makeTempDir();
    const roomDir = makeTempDir("shrooms-g72-room2-");
    let nowMs = Date.parse("2027-01-01T12:00:00.000Z");
    let sidecarLive = false;
    const service = new TalkingStickService({
      dataDir,
      hostId: "host-1",
      now: () => new Date(nowMs),
      processLivenessChecker: () => "alive",
      antigravitySidecarChecker: () => ({ live: sidecarLive, manifestInstalled: true, enabledInConfig: true })
    });
    try {
      const joined = service.joinPath({
        context_path: roomDir,
        agent_id: "claude:worker1",
        process_metadata: { host_id: "host-1", pid: 888, process_started_at: "2027-01-01T10:00:00Z" }
      });
      const convUnreg = "cccc1111-2222-3333-4444-555555555555";
      const unregEndpoint = {
        transport: "antigravity_app" as const,
        address: convUnreg,
        secret: null,
        harness_session_id: `harness:${convUnreg}`,
        host_id: "host-1",
        pid: 777,
        process_started_at: "2027-01-01T10:00:00Z"
      };

      // Automatic designation skips unregistered Desktop chat; manual designation refuses without registration.
      const autoPrep = service.prepareKeeperDesignation({
        room_id: joined.room_id,
        alias: "unreg",
        agent_id: "agy:unreg1",
        endpoint: unregEndpoint,
        automatic: true
      });
      assert.deepEqual(autoPrep, {});
      assert.throws(
        () =>
          service.prepareKeeperDesignation({
            room_id: joined.room_id,
            alias: "unreg",
            agent_id: "agy:unreg1",
            endpoint: unregEndpoint,
            automatic: false
          }),
        /Register this Antigravity Desktop keeper/
      );

      // Unregistered Desktop chat asking a room must NOT record an antigravity_app return address.
      const asked = await service.askRoom({
        room_id: joined.room_id,
        agent_id: "agy:unreg1",
        to: ["claude:worker1"],
        body: "Question from unregistered Desktop chat",
        return_address: unregEndpoint
      });
      assert.equal(asked.return_address, undefined);

      // Registered keeper with sidecar off reports keeper_reachable: false in overdue blockers.
      service.registerKeeper({
        alias: "deskoff",
        agent_id: "agy:unreg1",
        endpoint: unregEndpoint,
        verified_challenge: true
      });
      service.setRoomKeeper({ room_id: joined.room_id, alias: "deskoff", agent_id: "human:operator" });
      service.addBlocker({ room_id: joined.room_id, agent_id: "claude:worker1", body: "Needs decision" });
      nowMs += 20 * 60_000;
      const overdue = service.listOverdueBlockers({ room_id: joined.room_id });
      assert.equal(overdue.length, 1);
      assert.equal(overdue[0]!.keeper_reachable, false);

      // Takeover binds to the exact dispatched challenge and consumes it atomically at commit:
      // unregistering afterward must reject reusing the same code.
      const convB = "dddd1111-2222-3333-4444-555555555555";
      const endpointB = {
        transport: "antigravity_app" as const,
        address: convB,
        secret: null,
        harness_session_id: `harness:${convB}`,
        host_id: "host-1",
        pid: 777,
        process_started_at: "2027-01-01T10:00:00Z"
      };
      const chB = service.createAntigravityKeeperChallenge({
        alias: "deskoff",
        agent_id: "agy:takeover-b",
        endpoint: endpointB
      });
      assert.equal(chB.already_registered, false);
      if (chB.already_registered) return;

      // Undispatched challenge must be rejected even with the right code.
      const wdb = openDatabase({ dataDir });
      const rawCode = (
        wdb.prepare("SELECT code FROM keeper_registration_challenges WHERE challenge_id = ?").get(chB.challenge_id) as { code: string }
      ).code;
      assert.throws(
        () => service.verifyAntigravityKeeperChallenge({ alias: "deskoff", agent_id: "agy:takeover-b", endpoint: endpointB, code: rawCode }),
        /invalid, expired, or does not match/
      );

      // Mark dispatched (as the sidecar does before send-message), verify throws keeper_alias_in_use, then takeover commits.
      wdb.prepare("UPDATE keeper_registration_challenges SET dispatched_at = ? WHERE challenge_id = ?")
        .run(new Date(nowMs).toISOString(), chB.challenge_id);
      wdb.close();

      assert.throws(
        () => service.verifyAntigravityKeeperChallenge({ alias: "deskoff", agent_id: "agy:takeover-b", endpoint: endpointB, code: rawCode }),
        /already registered to another session/
      );
      const takeover = service.prepareKeeperTakeover({
        alias: "deskoff",
        agent_id: "agy:takeover-b",
        endpoint: endpointB,
        verification_code: rawCode
      });
      takeover.commit();

      // Operator unregisters deskoff; B must NOT be able to reuse the already-consumed takeover code.
      assert.equal(service.unregisterKeeper({ alias: "deskoff", agent_id: "human:operator" }), true);
      assert.throws(
        () => service.verifyAntigravityKeeperChallenge({ alias: "deskoff", agent_id: "agy:takeover-b", endpoint: endpointB, code: rawCode }),
        /invalid, expired, or does not match/
      );
    } finally {
      service.close();
    }
  });

  it("renders catch-up only and not enabled delivery states consistently across portal.js, Orrery, and basic themes", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    for (const rel of ["themes/portal.js", "themes/orrery/theme.js", "themes/basic/app.js"]) {
      const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      assert.match(src, /delivery_state === "not_enabled"/, `${rel} should handle not_enabled`);
      assert.match(src, /delivery_state === "catch_up_only"/, `${rel} should handle catch_up_only`);
      assert.match(src, /catch-up only/, `${rel} should display catch-up only`);
      assert.match(src, /not enabled/, `${rel} should display not enabled`);
    }
  });

  it("distinguishes every skill-driven --check state without creating a store or leaking secrets", async () => {
    const dataDir = makeTempDir("shrooms-g72-chk-data-");
    const homeDir = makeTempDir("shrooms-g72-chk-home-");
    const convId = "eeee1111-2222-3333-4444-555555555555";
    const desktopIdentity = {
      agent_id: "agy:desk-chk",
      process_metadata: {
        host_id: "host-1",
        pid: 777,
        process_started_at: "2027-01-01T10:00:00Z",
        harness_name: "antigravity",
        harness_session_id: `harness:${convId}`,
        harness_host_id: "host-1",
        harness_pid: 777,
        harness_process_started_at: "2027-01-01T10:00:00Z",
        harness_surface: "desktop",
        exact_conversation_id: true
      }
    };

    // Neither ~/.gemini/config nor store exists -> setup: unknown, never creates rooms.sqlite!
    const bothMissing = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(bothMissing.setup, "unknown");
    assert.equal(bothMissing.chat, "not_registered");
    assert.equal(bothMissing.next, "approve_outside_sandbox");
    assert.equal(fs.existsSync(path.join(dataDir, "rooms.sqlite")), false);
    // Privacy check: conversation ID never appears in JSON output.
    assert.ok(!JSON.stringify(bothMissing).includes(convId));

    // Failed process inspection (e.g. setuid ps blocked under sandbox-exec) with exact convId -> chat: sandbox_blocked.
    const psBlockedRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: {
        agent_id: "agy:desk-chk",
        process_metadata: {
          host_id: "host-1",
          pid: 777,
          process_started_at: null,
          harness_name: "antigravity",
          harness_session_id: `harness:${convId}`,
          harness_surface: "unknown",
          exact_conversation_id: true
        }
      },
      env: { ANTIGRAVITY_CONVERSATION_ID: convId },
      parentPid: 999999,
      inspector: makeInspector({})
    });
    assert.equal(psBlockedRes.chat, "sandbox_blocked");
    assert.equal(psBlockedRes.next, "approve_outside_sandbox");

    // Wrong session (IDE / CLI / trajectory-only) reports chat: not_desktop.
    const ideRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: { ...desktopIdentity, process_metadata: { ...desktopIdentity.process_metadata, harness_surface: "ide" } },
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(ideRes.chat, "not_desktop");
    assert.equal(ideRes.next, "open_desktop_chat");

    // Create ~/.gemini/config -> now manifest_missing.
    fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true, mode: 0o700 });
    const missingManifest = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(missingManifest.setup, "manifest_missing");
    assert.equal(missingManifest.next, "run_setup_antigravity");

    // Malformed or wrong-dataDir manifest -> manifest_stale (even if sidecar is live!).
    const fakeAgentApi: AgentApiRunner = async () => ({ ok: true, stdout: "{}", stderr: "", exitCode: 0 });
    const sidecar = await startAntigravitySidecar({ dataDir, hostId: "host-1", agentapi: fakeAgentApi });
    handles.push(sidecar);
    installAntigravitySidecarManifest({
      command: process.execPath,
      args: ["antigravity-sidecar"],
      dataDir: "/tmp/other-store-dir",
      homeDir
    });
    const staleManifest = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(staleManifest.setup, "manifest_stale");
    assert.equal(staleManifest.next, "run_setup_antigravity");

    // Valid manifest + sidecar stopped + not enabled in config -> off.
    await sidecar.close();
    installAntigravitySidecarManifest({
      command: process.execPath,
      args: ["antigravity-sidecar"],
      dataDir,
      homeDir
    });
    const offRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(offRes.setup, "off");
    assert.equal(offRes.next, "enable_in_automations");

    // Enabled in config + no descriptor yet -> starting.
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "config.json"),
      JSON.stringify({ sidecars: { "shrooms-keeper": { enabled: true } } }),
      { mode: 0o600 }
    );
    const startingRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(startingRes.setup, "starting");
    assert.equal(startingRes.next, "wait_and_recheck");

    // Enabled in config + stale descriptor -> unreachable.
    fs.mkdirSync(path.join(dataDir, "antigravity-sidecar"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dataDir, "antigravity-sidecar", "bridge.json"),
      JSON.stringify({
        version: 1,
        instance_id: "dead-inst",
        pid: 999999,
        process_started_at: "2027-01-01T10:00:00Z",
        socket_path: path.join(dataDir, "antigravity-sidecar", "dead.sock"),
        data_dir: dataDir,
        started_at: "2027-01-01T10:00:00Z"
      }),
      { mode: 0o600 }
    );
    const unreachableRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(unreachableRes.setup, "unreachable");
    assert.equal(unreachableRes.next, "check_automations_up");

    // Sandbox-blocked store (stat EACCES AND open SQLITE_CANTOPEN) -> chat: sandbox_blocked.
    const db = openDatabase({ dataDir });
    db.close();
    const statBlockedRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId },
      statPath: () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
    });
    assert.equal(statBlockedRes.chat, "sandbox_blocked");
    assert.equal(statBlockedRes.next, "approve_outside_sandbox");

    const sandboxRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId },
      openReadonlyDb: () => {
        throw Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" });
      }
    });
    assert.equal(sandboxRes.chat, "sandbox_blocked");
    assert.equal(sandboxRes.next, "approve_outside_sandbox");

    // Socket connect EACCES in ping detail -> setup: sandbox_blocked (not unreachable).
    const socketBlockedRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId },
      pingSidecar: async () => ({ live: false, error: "antigravity_sidecar_unavailable", detail: "connect:EACCES" })
    });
    assert.equal(socketBlockedRes.setup, "sandbox_blocked");
    assert.equal(socketBlockedRes.next, "approve_outside_sandbox");

    // Manifest with args: [] or directory command -> manifest_stale even with sidecar live.
    const sidecar2 = await startAntigravitySidecar({ dataDir, hostId: "host-1", agentapi: fakeAgentApi });
    handles.push(sidecar2);
    installAntigravitySidecarManifest({ command: process.execPath, args: [], dataDir, homeDir });
    const emptyArgsRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(emptyArgsRes.setup, "manifest_stale");

    installAntigravitySidecarManifest({ command: dataDir, args: ["antigravity-sidecar"], dataDir, homeDir });
    const dirCmdRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(dirCmdRes.setup, "manifest_stale");

    // Malformed config.json with sidecar stopped -> setup: unknown (never off).
    await sidecar2.close();
    installAntigravitySidecarManifest({ command: process.execPath, args: ["antigravity-sidecar"], dataDir, homeDir });
    fs.writeFileSync(path.join(homeDir, ".gemini", "config", "config.json"), "{broken json", { mode: 0o600 });
    const badCfgRes = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(badCfgRes.setup, "unknown");
    assert.equal(badCfgRes.next, "inspect_config");
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "config.json"),
      JSON.stringify({ sidecars: { "shrooms-keeper": { enabled: true } } }),
      { mode: 0o600 }
    );

    // Sidecar live + unregistered -> setup: live, chat: not_registered, next: register.
    const sidecar3 = await startAntigravitySidecar({ dataDir, hostId: "host-1", agentapi: fakeAgentApi });
    handles.push(sidecar3);
    const readyToReg = await inspectAntigravityKeeperSetup({
      dataDir,
      homeDir,
      hostId: "host-1",
      identity: desktopIdentity,
      env: { ANTIGRAVITY_CONVERSATION_ID: convId }
    });
    assert.equal(readyToReg.setup, "live");
    assert.equal(readyToReg.chat, "not_registered");
    assert.equal(readyToReg.next, "register");
  });

  it("switches an existing Claude keeper alias to Antigravity Desktop via private challenge + operator takeover preserving rooms without unregister", async () => {
    const dataDir = makeTempDir("shrooms-g72-switch-data-");
    const homeDir = makeTempDir("shrooms-g72-switch-home-");
    const roomA = makeTempDir("shrooms-g72-switch-roomA-");
    const roomB = makeTempDir("shrooms-g72-switch-roomB-");
    const nowMs = Date.parse("2027-01-01T14:00:00.000Z");

    const sent: string[] = [];
    const fakeAgentApi: AgentApiRunner = async (args) => {
      if (args[0] === "send-message") sent.push(args[args.length - 1]!);
      return { ok: true, stdout: '{"ok":true}', stderr: "", exitCode: 0 };
    };

    const service = new TalkingStickService({
      dataDir,
      hostId: "host-1",
      now: () => new Date(nowMs),
      processLivenessChecker: () => "alive",
      antigravitySidecarChecker: () => ({ live: true, manifestInstalled: true, enabledInConfig: true })
    });
    const sidecar = await startAntigravitySidecar({
      dataDir,
      hostId: "host-1",
      now: () => new Date(nowMs),
      agentapi: fakeAgentApi
    });
    handles.push(sidecar);
    installAntigravitySidecarManifest({ command: process.execPath, args: ["antigravity-sidecar"], dataDir, homeDir });
    fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "config.json"),
      JSON.stringify({ sidecars: { "shrooms-keeper": { enabled: true } } }),
      { mode: 0o600 }
    );

    try {
      // 1. Existing Claude keeper owns alias "ops" and two rooms.
      service.registerKeeper({
        alias: "ops",
        agent_id: "claude:oldkeeper",
        endpoint: {
          transport: "claude_inbox",
          address: "/tmp/claude-old.sock",
          secret: "old-secret",
          harness_session_id: "harness:claude-sess-1",
          host_id: "host-1",
          pid: 400,
          process_started_at: "2027-01-01T09:00:00Z"
        }
      });
      const rA = service.joinPath({
        context_path: roomA,
        agent_id: "codex:workerA",
        process_metadata: { host_id: "host-1", pid: 401, process_started_at: "2027-01-01T09:00:00Z" }
      });
      const rB = service.joinPath({
        context_path: roomB,
        agent_id: "codex:workerB",
        process_metadata: { host_id: "host-1", pid: 402, process_started_at: "2027-01-01T09:00:00Z" }
      });
      service.setRoomKeeper({ room_id: rA.room_id, alias: "ops", agent_id: "human:operator" });
      service.setRoomKeeper({ room_id: rB.room_id, alias: "ops", agent_id: "human:operator" });

      // 2. Antigravity Desktop chat runs --check: must NOT see Claude's alias as registered_here!
      const convDesktop = "ffff1111-2222-3333-4444-555555555555";
      const desktopIdentity = {
        agent_id: "agy:newkeeper",
        process_metadata: {
          host_id: "host-1",
          pid: 777,
          process_started_at: "2027-01-01T10:00:00Z",
          harness_name: "antigravity",
          harness_session_id: `harness:${convDesktop}`,
          harness_host_id: "host-1",
          harness_pid: 777,
          harness_process_started_at: "2027-01-01T10:00:00Z",
          harness_surface: "desktop",
          exact_conversation_id: true
        }
      };
      const beforeCheck = await inspectAntigravityKeeperSetup({
        dataDir,
        homeDir,
        hostId: "host-1",
        identity: desktopIdentity,
        env: { ANTIGRAVITY_CONVERSATION_ID: convDesktop }
      });
      assert.equal(beforeCheck.setup, "live");
      assert.equal(beforeCheck.chat, "not_registered");
      assert.equal(beforeCheck.next, "register");

      // 3. Explicit switch: private challenge -> verify hits keeper_alias_in_use -> operator takeover prompt -> commit.
      const desktopEndpoint = {
        transport: "antigravity_app" as const,
        address: convDesktop,
        secret: null,
        harness_session_id: `harness:${convDesktop}`,
        host_id: "host-1",
        pid: 777,
        process_started_at: "2027-01-01T10:00:00Z"
      };
      const ch = service.createAntigravityKeeperChallenge({
        alias: "ops",
        agent_id: "agy:newkeeper",
        endpoint: desktopEndpoint
      });
      assert.equal(ch.already_registered, false);
      if (ch.already_registered) return;
      const delivered = await sendAntigravityRegistrationChallenge(dataDir, {
        challenge_id: ch.challenge_id,
        conversation_id: convDesktop
      });
      assert.equal(delivered.outcome, "queued");
      const code = /--verify ([a-f0-9]+)/.exec(sent[0]!)![1]!;

      assert.throws(
        () => service.verifyAntigravityKeeperChallenge({ alias: "ops", agent_id: "agy:newkeeper", endpoint: desktopEndpoint, code }),
        /already registered to another session/
      );

      // Prepare takeover without committing: old Claude keeper stays untouched.
      const takeover = service.prepareKeeperTakeover({
        alias: "ops",
        agent_id: "agy:newkeeper",
        endpoint: desktopEndpoint,
        verification_code: code
      });
      assert.equal(takeover.request.rooms.length, 2);
      assert.equal(service.getRoomKeeper(rA.room_id)?.agent_id, "claude:oldkeeper");

      // Operator approves takeover (no unregister!). Both room bindings stay intact on ops.
      takeover.commit();
      assert.equal(service.getRoomKeeper(rA.room_id)?.agent_id, "agy:newkeeper");
      assert.equal(service.getRoomKeeper(rB.room_id)?.agent_id, "agy:newkeeper");
      assert.equal(service.getRoomKeeper(rA.room_id)?.transport, "antigravity_app");

      // Now --check is idempotent: setup: live, chat: registered_here (2 rooms), next: check_inbox!
      const afterCheck = await inspectAntigravityKeeperSetup({
        dataDir,
        homeDir,
        hostId: "host-1",
        identity: desktopIdentity,
        env: { ANTIGRAVITY_CONVERSATION_ID: convDesktop }
      });
      assert.equal(afterCheck.setup, "live");
      assert.equal(afterCheck.chat, "registered_here");
      assert.equal(afterCheck.next, "check_inbox");
      if (afterCheck.registration.status === "registered_here") {
        assert.equal(afterCheck.registration.alias, "ops");
        assert.equal(afterCheck.registration.rooms, 2);
      }

      // Even if sidecar later goes off, --check preserves chat: registered_here (never prompts second registration).
      await sidecar.close();
      const offlineRegCheck = await inspectAntigravityKeeperSetup({
        dataDir,
        homeDir,
        hostId: "host-1",
        identity: desktopIdentity,
        env: { ANTIGRAVITY_CONVERSATION_ID: convDesktop }
      });
      assert.equal(offlineRegCheck.chat, "registered_here");
      assert.equal(offlineRegCheck.setup, "starting");
    } finally {
      service.close();
    }
  });
});
