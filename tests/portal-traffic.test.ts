import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, expect, test, vi } from "vitest";
import { createPortalServer, type PortalServerHandle } from "../src/portal/server.js";
import type { PortalStreamEnvelope } from "../src/portal/stream.js";
import { resolveBuiltinThemeByName, type PortalDataSection } from "../src/portal/theme.js";
import { TalkingStickService, parsePortalTrafficCursor } from "../src/service.js";
import type { PortalTrafficItem } from "../src/types.js";

const HOST = "fixture-host";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeFixture(options: {
  wakeOutcome?: () => "steered" | "queued" | "failed";
} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-portal-traffic-test-")));
  const dataDir = path.join(root, "data");
  const serverDir = path.join(root, "server");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", serverDir);
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  vi.stubEnv("CODEX_HOME", "");
  vi.stubEnv("GROK_HOME", "");

  let clockMs = Date.now();
  const wakes: Array<{ transport: string; address: string; text: string }> = [];
  let outcomeFn = options.wakeOutcome ?? (() => "steered");

  const service = new TalkingStickService({
    dataDir,
    hostId: HOST,
    now: () => new Date(clockMs),
    processLivenessChecker: () => "alive",
    keeperSessionProof: () => true,
    nativeWakeTransport: {
      deliver: async (req) => {
        wakes.push({ transport: req.transport, address: req.address, text: req.text });
        const outcome = outcomeFn();
        if (outcome === "failed") return { outcome: "failed", error: "fixture_failed", detail: "raw_secret_detail" };
        return { outcome };
      }
    }
  });
  cleanups.push(() => service.close());

  const makeRoomDir = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    return dir;
  };

  const advanceClock = (ms = 1000) => {
    clockMs += ms;
  };

  const setWakeOutcome = (fn: () => "steered" | "queued" | "failed") => {
    outcomeFn = fn;
  };

  return { root, dataDir, service, makeRoomDir, wakes, advanceClock, setWakeOutcome };
}

function rawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function startPortal(
  dataDir: string,
  allowedData?: ReadonlySet<PortalDataSection>
): Promise<{ portal: PortalServerHandle; port: number; host: string; token: string }> {
  const orrery = resolveBuiltinThemeByName("orrery");
  const theme = allowedData ? { ...orrery, allowedData } : orrery;
  const portal = await createPortalServer({
    dataDir,
    theme,
    streamOptions: { eventPollMs: 15, modelPollMs: 250 }
  });
  cleanups.push(() => portal.close());
  const url = new URL(portal.url);
  return { portal, port: Number(url.port), host: url.host, token: portal.token };
}

async function connectSse(port: number, host: string, token: string): Promise<{
  events: PortalStreamEnvelope[];
  waitFor: (predicate: (env: PortalStreamEnvelope) => boolean, timeoutMs?: number) => Promise<PortalStreamEnvelope>;
  close: () => void;
}> {
  const events: PortalStreamEnvelope[] = [];
  const waiters: Array<{ predicate: (env: PortalStreamEnvelope) => boolean; resolve: (env: PortalStreamEnvelope) => void }> = [];
  const controller = new AbortController();
  const res = await fetch(`http://${host}/api/v1/events`, {
    headers: { "X-Portal-Token": token },
    signal: controller.signal
  });
  if (!res.ok || !res.body) throw new Error(`SSE connect failed: ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const dataLines = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
          if (!dataLines.length) continue;
          const env = JSON.parse(dataLines.join("\n")) as PortalStreamEnvelope;
          events.push(env);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (waiters[i]!.predicate(env)) {
              const w = waiters.splice(i, 1)[0]!;
              w.resolve(env);
            }
          }
        }
      }
    } catch {
      // Closed by AbortController.
    }
  })();

  return {
    events,
    waitFor(predicate, timeoutMs = 2000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE event")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (env) => {
            clearTimeout(timer);
            resolve(env);
          }
        });
      });
    },
    close() {
      controller.abort();
    }
  };
}

function extractAckToken(text: string): string {
  const match = /ack: tt ack ([A-Za-z0-9]+)/.exec(text);
  if (!match) throw new Error(`No ack token found in wake text: ${text}`);
  return match[1]!;
}

test("cross-group keeper ask and reply attribute event-time source/return without promoting visitor or conflating rooms with keepers", async () => {
  const { root, service, makeRoomDir, wakes, advanceClock, setWakeOutcome } = makeFixture();
  const dirA = makeRoomDir("alpha");
  const dirB = makeRoomDir("beta");
  const roomA = service.joinPath({ context_path: dirA, agent_id: "codex:worker-a" });
  const roomB = service.joinPath({ context_path: dirB, agent_id: "codex:worker-b" });

  const metaA = {
    host_id: HOST, pid: 5101, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-a", harness_host_id: HOST, harness_pid: 5101,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  const addrA = path.join(root, "keeper-a.sock");
  service.registerKeeper({
    alias: "keeper-a", agent_id: "claude:keeper-a",
    endpoint: { ...metaA, transport: "claude_inbox", address: addrA, secret: "secret-a-never-leak" }
  });
  service.setRoomKeeper({ room_id: roomA.room_id, agent_id: "human:wojtek", alias: "keeper-a" });

  const metaB = {
    host_id: HOST, pid: 5202, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-b", harness_host_id: HOST, harness_pid: 5202,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  service.registerKeeper({
    alias: "keeper-b", agent_id: "claude:keeper-b",
    endpoint: { ...metaB, transport: "claude_inbox", address: path.join(root, "keeper-b.sock"), secret: "secret-b-never-leak" }
  });
  service.setRoomKeeper({ room_id: roomB.room_id, agent_id: "human:wojtek", alias: "keeper-b" });

  const inboxA = service.readKeeperConversation("keeper-a", 1).inbox!;
  const inboxB = service.readKeeperConversation("keeper-b", 1).inbox!;

  // Keeper A (visitor to room B) asks room B with its matching return address.
  const asked = await service.askRoom({
    room_id: roomB.room_id,
    agent_id: "claude:keeper-a",
    process_metadata: metaA,
    to: "room",
    body: "Cross-group check for beta",
    return_address: {
      transport: "claude_inbox",
      address: addrA,
      secret: "secret-a-never-leak",
      harness_session_id: metaA.harness_session_id,
      host_id: HOST,
      pid: metaA.pid,
      process_started_at: metaA.process_started_at
    }
  });

  // Designation badge semantics must stay unchanged: Keeper A is NOT room B's designated keeper.
  const roomBEvents = service.getRecentRoomEvents({ room_id: roomB.room_id, limit: 10 });
  const askEvent = roomBEvents.find((e) => e.event_seq === asked.event_seq)!;
  expect(askEvent.payload?.keeper_alias).toBeUndefined();
  expect(askEvent.payload?.traffic_source_keeper).toEqual({ inbox: inboxA, alias: "keeper-a", cross_group: true });

  // Traffic projects keeper A -> room B (NEVER keeper A -> keeper B) with event-time cross_group: true.
  const afterAsk = service.listPortalTraffic();
  expect(afterAsk.items).toHaveLength(1);
  expect(afterAsk.items[0]).toMatchObject({
    id: `ka:${asked.event_seq}`,
    route_kind: "keeper_ask",
    room_id: roomB.room_id,
    from: { kind: "keeper", inbox: inboxA, alias: "keeper-a" },
    to: { kind: "room", room_id: roomB.room_id, label: "beta" },
    delivery_state: "posted",
    routable: true,
    cross_group: true
  });
  expect(JSON.stringify(afterAsk)).not.toContain(inboxB);
  expect(JSON.stringify(afterAsk)).not.toContain("secret-a-never-leak");
  expect(JSON.stringify(afterAsk)).not.toContain(addrA);

  // Reply with queued-only delivery MUST NOT appear as confirmed traffic.
  advanceClock();
  setWakeOutcome(() => "queued");
  const queuedReply = await service.replyToRequestAndWake({
    request_id: asked.request_id,
    agent_id: "codex:worker-b",
    body: "Queued reply not confirmed yet"
  });
  expect(queuedReply.return_delivery?.status).toBe("queued");
  expect(service.listPortalTraffic().items.map((i) => i.id)).toEqual([`ka:${asked.event_seq}`]);

  // Reply with woken delivery DOES appear as confirmed transport evidence (not yet acknowledged).
  advanceClock();
  setWakeOutcome(() => "steered");
  const wokenReply = await service.replyToRequestAndWake({
    request_id: asked.request_id,
    agent_id: "codex:worker-b",
    body: "Confirmed cross-group reply"
  });
  expect(wokenReply.return_delivery?.status).toBe("woken");
  const afterWoken = service.listPortalTraffic();
  expect(afterWoken.items.map((i) => i.id)).toEqual([
    `vr:${asked.request_id}:${wokenReply.event_seq}`,
    `ka:${asked.event_seq}`
  ]);
  expect(afterWoken.items[0]).toMatchObject({
    route_kind: "visitor_reply",
    from: { kind: "room", room_id: roomB.room_id, label: "beta" },
    to: { kind: "keeper", inbox: inboxA, alias: "keeper-a" },
    delivery_state: "woken",
    acknowledged_at: null,
    routable: true,
    cross_group: true
  });

  // Late ACK upgrades the woken reply to acknowledged (and promotes the earlier queued reply too).
  const wokenToken = extractAckToken(wakes[wakes.length - 1]!.text);
  advanceClock();
  service.acknowledgeNativeDelivery({
    token: wokenToken,
    agent_id: "claude:keeper-a",
    harness_session_id: metaA.harness_session_id,
    host_id: HOST
  });
  const afterAck = service.listPortalTraffic();
  expect(afterAck.items[0]).toMatchObject({
    id: `vr:${asked.request_id}:${wokenReply.event_seq}`,
    delivery_state: "acknowledged"
  });
  expect(afterAck.items[0]!.acknowledged_at).toBeTruthy();
  expect(JSON.stringify(afterAck)).not.toContain(wokenToken);

  // Forged/mismatched return address: ask is attributed to Keeper A, but reply to a different endpoint is NOT.
  advanceClock();
  const mismatchedAsk = await service.askRoom({
    room_id: roomB.room_id,
    agent_id: "claude:keeper-a",
    process_metadata: metaA,
    to: "room",
    body: "Ask with mismatched return socket",
    return_address: {
      transport: "claude_inbox",
      address: path.join(root, "different.sock"),
      secret: "other-secret",
      harness_session_id: metaA.harness_session_id,
      host_id: HOST,
      pid: metaA.pid,
      process_started_at: metaA.process_started_at
    }
  });
  const mismatchedReply = await service.replyToRequestAndWake({
    request_id: mismatchedAsk.request_id,
    agent_id: "codex:worker-b",
    body: "Reply to mismatched endpoint"
  });
  expect(service.listPortalTraffic().items.some((i) => i.id === `vr:${mismatchedAsk.request_id}:${mismatchedReply.event_seq}`)).toBe(false);
  expect(service.listPortalTraffic().items.some((i) => i.id === `ka:${mismatchedAsk.event_seq}`)).toBe(true);
});

test("excludes private operator keeper conversations, negative boot digests, digest bodies, and tokens while observing late ACKs on old events via SSE", async () => {
  const { root, dataDir, service, makeRoomDir, wakes, advanceClock, setWakeOutcome } = makeFixture();
  const dirA = makeRoomDir("alpha");
  const roomA = service.joinPath({ context_path: dirA, agent_id: "codex:worker-a" });
  const metaA = {
    host_id: HOST, pid: 5301, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-a", harness_host_id: HOST, harness_pid: 5301,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  service.registerKeeper({
    alias: "keeper-a", agent_id: "claude:keeper-a",
    endpoint: { ...metaA, transport: "claude_inbox", address: path.join(root, "keeper-a.sock"), secret: "top-secret-token" }
  });
  service.setRoomKeeper({ room_id: roomA.room_id, agent_id: "human:wojtek", alias: "keeper-a" });

  // Private operator conversation (question + reply): MUST NEVER appear in traffic or SSE traffic.
  const privQ = await service.messageKeeper({ alias: "keeper-a", agent_id: "human:wojtek", body: "PRIVATE_OP_SECRET_BODY" });
  service.replyToKeeperConversation({
    request_id: privQ.request_id,
    agent_id: "claude:keeper-a",
    process_metadata: metaA,
    body: "PRIVATE_KEEPER_REPLY_SECRET"
  });

  // Worker attention with digest_body and synthetic negative boot digest: MUST NEVER appear.
  service.beginHoldDigestStartup("boot-1");
  service.recordWorkerHoldDigests(
    [
      { worker_id: "w1", generation: 1, hold_reason: "protocol_error", cwd: dirA, body: "Held w1" },
      { worker_id: "w2", generation: 1, hold_reason: "auth_required", cwd: dirA, body: "Held w2" }
    ],
    "boot-1",
    () => "SYNTHETIC_DIGEST_BODY_NEVER_LEAK"
  );
  await service.flushWakes(roomA.room_id);

  // Raise a real blocker (queued first -> invisible, then woken -> visible, then late ACK -> SSE update).
  setWakeOutcome(() => "queued");
  const blocker = service.addBlocker({ room_id: roomA.room_id, agent_id: "codex:worker-a", body: "Need approval for schema" });
  await service.flushWakes(roomA.room_id);
  const queuedBlockerWake = wakes[wakes.length - 1]!;
  const blockerToken = extractAckToken(queuedBlockerWake.text);

  // Before ACK, queued delivery is NOT visible in traffic; private chat and digest are NOT visible.
  const beforeAck = service.listPortalTraffic();
  expect(beforeAck.items).toEqual([]);
  expect(JSON.stringify(beforeAck)).not.toContain("PRIVATE_OP_SECRET_BODY");
  expect(JSON.stringify(beforeAck)).not.toContain("SYNTHETIC_DIGEST_BODY_NEVER_LEAK");

  // Start portal with Orrery (which declares BOTH keeper_messages AND traffic) and connect SSE.
  const { portal, port, host, token } = await startPortal(dataDir);
  const sse = await connectSse(port, host, token);
  cleanups.push(() => sse.close());

  // Send newer ordinary room messages so the blocker event is now an OLD event.
  for (let i = 0; i < 5; i += 1) {
    advanceClock();
    service.sendMessage({ room_id: roomA.room_id, agent_id: "codex:worker-a", body: `Ordinary chatter ${i}` });
  }
  // Also send another private operator message while SSE is open: must NOT emit a traffic SSE frame.
  await service.messageKeeper({ alias: "keeper-a", agent_id: "human:wojtek", body: "PRIVATE_LIVE_SECRET" });
  portal.stream.syncNow();

  // Late ACK on the OLD blocker delivery: must appear in SSE traffic as acknowledged.
  advanceClock();
  const ackRes = service.acknowledgeNativeDelivery({
    token: blockerToken,
    agent_id: "claude:keeper-a",
    harness_session_id: metaA.harness_session_id,
    host_id: HOST
  });
  expect(ackRes.status).toBe("acknowledged");
  portal.stream.syncNow();

  const trafficEnv = await sse.waitFor((env) => env.kind === "traffic");
  const trafficItem = (trafficEnv.payload as { item: PortalTrafficItem }).item;
  expect(trafficItem).toMatchObject({
    route_kind: "keeper_delivery",
    event_type: "blocker_added",
    delivery_state: "acknowledged",
    from: { kind: "room", room_id: roomA.room_id },
    to: { kind: "keeper", alias: "keeper-a" }
  });
  expect(trafficItem.summary).toContain(blocker.blocker_id);
  expect(JSON.stringify(trafficEnv)).not.toContain(blockerToken);
  expect(JSON.stringify(trafficEnv)).not.toContain("PRIVATE_LIVE_SECRET");
  expect(JSON.stringify(trafficEnv)).not.toContain("SYNTHETIC_DIGEST_BODY_NEVER_LEAK");

  // Repeat ACK must NOT emit a duplicate SSE traffic frame.
  const trafficCountBefore = sse.events.filter((e) => e.kind === "traffic").length;
  const repeatAck = service.acknowledgeNativeDelivery({
    token: blockerToken,
    agent_id: "claude:keeper-a",
    harness_session_id: metaA.harness_session_id,
    host_id: HOST
  });
  expect(repeatAck.status).toBe("already_acknowledged");
  portal.stream.syncNow();
  await new Promise((r) => setTimeout(r, 60));
  expect(sse.events.filter((e) => e.kind === "traffic").length).toBe(trafficCountBefore);

  // HTTP GET /api/v1/traffic matches and never contains private operator chat.
  const res = await rawRequest(port, {
    path: "/api/v1/traffic",
    headers: { Host: host, "X-Portal-Token": token }
  });
  expect(res.status).toBe(200);
  expect(res.body).not.toContain("PRIVATE_OP_SECRET_BODY");
  expect(res.body).not.toContain("PRIVATE_KEEPER_REPLY_SECRET");
  expect(res.body).not.toContain("PRIVATE_LIVE_SECRET");
  expect(res.body).not.toContain("SYNTHETIC_DIGEST_BODY_NEVER_LEAK");
  expect(res.body).not.toContain("top-secret-token");
});

test("enforces identical section permissions on GET /api/v1/traffic and SSE across mixed permission combinations", async () => {
  const { root, dataDir, service, makeRoomDir } = makeFixture();
  const dirA = makeRoomDir("alpha");
  const roomA = service.joinPath({ context_path: dirA, agent_id: "codex:worker-a" });
  const metaA = {
    host_id: HOST, pid: 5401, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-a", harness_host_id: HOST, harness_pid: 5401,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  service.registerKeeper({
    alias: "keeper-a", agent_id: "claude:keeper-a",
    endpoint: { ...metaA, transport: "claude_inbox", address: path.join(root, "keeper-a.sock"), secret: "s" }
  });
  service.setRoomKeeper({ room_id: roomA.room_id, agent_id: "human:wojtek", alias: "keeper-a" });

  const deniedSets: Array<PortalDataSection[]> = [
    ["rooms", "keepers", "messages", "keeper_messages"], // missing traffic
    ["traffic", "rooms", "keepers"],                     // missing messages
    ["traffic", "rooms", "messages"],                    // missing keepers
    ["traffic", "keepers", "messages"]                   // missing rooms
  ];

  for (const sections of deniedSets) {
    const { portal, port, host, token } = await startPortal(dataDir, new Set(sections));
    const sse = await connectSse(port, host, token);
    cleanups.push(() => sse.close());

    const res = await rawRequest(port, {
      path: "/api/v1/traffic",
      headers: { Host: host, "X-Portal-Token": token }
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, code: "undeclared_data" });

    // Generate a real confirmed exchange and verify SSE emits ZERO traffic frames.
    await service.askRoom({
      room_id: roomA.room_id,
      agent_id: "claude:keeper-a",
      process_metadata: metaA,
      to: "room",
      body: `Ask under ${sections.join(",")}`
    });
    portal.stream.syncNow();
    await new Promise((r) => setTimeout(r, 50));
    expect(sse.events.filter((e) => e.kind === "traffic")).toEqual([]);
    sse.close();
    await portal.close();
  }
});

test("supports deterministic SQL cursor pagination across ties, SQL filtering before LIMIT, alias transfer, rename, archive, and unregister", async () => {
  const { root, dataDir, service, makeRoomDir, advanceClock } = makeFixture();
  const dirA = makeRoomDir("alpha");
  const dirB = makeRoomDir("beta");
  const roomA = service.joinPath({ context_path: dirA, agent_id: "codex:worker-a" });
  const roomB = service.joinPath({ context_path: dirB, agent_id: "codex:worker-b" });

  const metaA = {
    host_id: HOST, pid: 5501, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-a", harness_host_id: HOST, harness_pid: 5501,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  const addrA = path.join(root, "keeper-a.sock");
  service.registerKeeper({
    alias: "keeper-a", agent_id: "claude:keeper-a",
    endpoint: { ...metaA, transport: "claude_inbox", address: addrA, secret: "sa" }
  });
  service.setRoomKeeper({ room_id: roomA.room_id, agent_id: "human:wojtek", alias: "keeper-a" });
  const inboxA = service.readKeeperConversation("keeper-a", 1).inbox!;

  const metaB = {
    host_id: HOST, pid: 5502, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-b", harness_host_id: HOST, harness_pid: 5502,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  service.registerKeeper({
    alias: "keeper-b", agent_id: "claude:keeper-b",
    endpoint: { ...metaB, transport: "claude_inbox", address: path.join(root, "keeper-b.sock"), secret: "sb" }
  });
  service.setRoomKeeper({ room_id: roomB.room_id, agent_id: "human:wojtek", alias: "keeper-b" });
  const inboxB = service.readKeeperConversation("keeper-b", 1).inbox!;

  // Create several exchanges across roomA and roomB.
  for (let i = 1; i <= 3; i += 1) {
    advanceClock();
    const ask = await service.askRoom({
      room_id: roomA.room_id,
      agent_id: "claude:keeper-a",
      process_metadata: metaA,
      to: "room",
      body: `Alpha ask ${i}`,
      return_address: {
        transport: "claude_inbox",
        address: addrA,
        secret: "sa",
        harness_session_id: metaA.harness_session_id,
        host_id: HOST,
        pid: metaA.pid,
        process_started_at: metaA.process_started_at
      }
    });
    advanceClock();
    await service.replyToRequestAndWake({
      request_id: ask.request_id,
      agent_id: "codex:worker-a",
      body: `Alpha reply ${i}`
    });
  }
  advanceClock();
  service.addBlocker({ room_id: roomB.room_id, agent_id: "codex:worker-b", body: "Beta blocker" });
  await service.flushWakes(roomB.room_id);

  // Also test cursor validation strictly.
  expect(parsePortalTrafficCursor("0:keeper_ask:ka:0")).toBeNull();
  expect(parsePortalTrafficCursor("5:unknown:ka:5")).toBeNull();
  expect(parsePortalTrafficCursor("5:keeper_ask:kd:5")).toBeNull();
  expect(parsePortalTrafficCursor("5:keeper_ask:ka:6")).toBeNull();
  expect(parsePortalTrafficCursor("5:keeper_ask:ka:5")).toMatchObject({ event_seq: 5, route_kind: "keeper_ask", id: "ka:5" });

  // Page through all 7 items with limit=2 via HTTP and verify zero duplicates, zero skips.
  const { port, host, token } = await startPortal(dataDir);
  const allPaged: PortalTrafficItem[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 10; guard += 1) {
    const query = cursor ? `?limit=2&before=${encodeURIComponent(cursor)}` : "?limit=2";
    const res = await rawRequest(port, {
      path: `/api/v1/traffic${query}`,
      headers: { Host: host, "X-Portal-Token": token }
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { items: PortalTrafficItem[]; has_more: boolean; next_before: string | null };
    allPaged.push(...body.items);
    if (!body.has_more) break;
    expect(body.next_before).toBeTruthy();
    cursor = body.next_before;
  }
  expect(allPaged).toHaveLength(7);
  expect(new Set(allPaged.map((i) => i.id)).size).toBe(7);

  // SQL filter before LIMIT: filtering for keeper B returns beta's item even with limit=1.
  const onlyB = await rawRequest(port, {
    path: `/api/v1/traffic?limit=1&keeper_inbox=${inboxB}`,
    headers: { Host: host, "X-Portal-Token": token }
  });
  expect(onlyB.status).toBe(200);
  const parsedB = JSON.parse(onlyB.body) as { items: PortalTrafficItem[]; has_more: boolean };
  expect(parsedB.items).toHaveLength(1);
  expect(parsedB.items[0]!.room_id).toBe(roomB.room_id);
  expect(parsedB.has_more).toBe(false);

  // Malformed query params return 400.
  const badCursor = await rawRequest(port, {
    path: "/api/v1/traffic?before=not-a-cursor",
    headers: { Host: host, "X-Portal-Token": token }
  });
  expect(badCursor.status).toBe(400);
  const badInbox = await rawRequest(port, {
    path: "/api/v1/traffic?keeper_inbox=short",
    headers: { Host: host, "X-Portal-Token": token }
  });
  expect(badInbox.status).toBe(400);

  // Rename keeper-a -> keeper-a-renamed: old items keep historical alias "keeper-a" AND same opaque inboxA.
  service.renameKeeper({ alias: "keeper-a", new_alias: "keeper-a-renamed", agent_id: "human:wojtek" });
  const afterRename = service.listPortalTraffic({ keeper_inbox: inboxA });
  expect(afterRename.items).toHaveLength(6);
  expect(afterRename.items.every((item) => {
    const k = item.from.kind === "keeper" ? item.from : item.to;
    return k.inbox === inboxA && k.alias === "keeper-a";
  })).toBe(true);

  // Transfer alias keeper-a-renamed to a brand-new session: new inboxA2 gets ZERO historical items from inboxA.
  service.prepareKeeperTakeover({
    alias: "keeper-a-renamed",
    agent_id: "codex:keeper-a-new",
    endpoint: {
      host_id: HOST, pid: 5599, process_started_at: "2026-12-13T10:10:00Z",
      harness_session_id: "harness:keeper-a-new",
      transport: "codex_queue", address: "keeper-a-new", secret: null
    }
  }).commit();
  const inboxA2 = service.readKeeperConversation("keeper-a-renamed", 1).inbox!;
  expect(inboxA2).not.toBe(inboxA);
  expect(service.listPortalTraffic({ keeper_inbox: inboxA2 }).items).toEqual([]);
  expect(service.listPortalTraffic({ keeper_inbox: inboxA }).items).toHaveLength(6);

  // Archive roomB (after resolving its blocker and leaving): beta's traffic disappears immediately.
  service.sendMessage({ room_id: roomB.room_id, agent_id: "human:wojtek", resolves: "B1", body: "Resolved for archive" });
  service.leaveRoom({ room_id: roomB.room_id, agent_id: "codex:worker-b" });
  const betaId = parsedB.items[0]!.id;
  service.setRoomArchived({ room_id: roomB.room_id, archived: true, agent_id: "human:wojtek" });
  expect(service.getPortalTrafficItem(betaId)).toBeNull();
  expect(service.listPortalTraffic({ room_id: roomB.room_id }).items).toEqual([]);
});

test("portal.js traffic state deduplicates live exchanges, updates late ACKs without second motion, and drops removed rooms", () => {
  const scriptPath = path.resolve(process.cwd(), "themes/portal.js");
  const code = fs.readFileSync(scriptPath, "utf8");
  const sandbox: Record<string, unknown> = {
    globalThis: {},
    Map, Set, Array, Object, Number, String, Boolean, Date, Math, JSON, Error, RegExp, URLSearchParams, Promise,
    crypto: { getRandomValues: (arr: Uint8Array) => arr.fill(7) },
    setTimeout, clearTimeout
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  const Portal = sandbox.RoomsPortal as {
    emptyState: () => Record<string, unknown>;
    applySnapshot: (s: Record<string, unknown>, snap: Record<string, unknown>) => void;
    applyEvent: (s: Record<string, unknown>, env: Record<string, unknown>) => string;
  };

  const state = Portal.emptyState();
  Portal.applySnapshot(state, {
    launch: "L1", rev: 1,
    rooms: [{ id: "r1", name: "alpha" }],
    keepers: [{ alias: "k1", inbox: "a".repeat(64) }]
  });

  const wokenItem: PortalTrafficItem = {
    id: "kd:10", event_seq: 10, route_kind: "keeper_delivery", cursor: "10:keeper_delivery:kd:10",
    at: "2026-12-13T10:00:00Z", updated_at: "2026-12-13T10:00:01Z",
    room_id: "r1", event_type: "blocker_added",
    from: { kind: "room", room_id: "r1", label: "alpha" },
    to: { kind: "keeper", inbox: "a".repeat(64), alias: "k1", label: "k1" },
    actor: "codex:1", summary: "B1: need review", body: "B1: need review",
    delivery_state: "woken", attempted_at: "2026-12-13T10:00:01Z", acknowledged_at: null,
    request_id: null, routable: true, cross_group: false
  };

  expect(Portal.applyEvent(state, { launch: "L1", rev: 2, kind: "traffic", payload: { item: wokenItem } })).toBe("applied");
  expect((state.traffic as PortalTrafficItem[])).toHaveLength(1);
  expect((state.traffic_motion_queue as PortalTrafficItem[])).toHaveLength(1);

  // Drain motion queue as Orrery does.
  (state.traffic_motion_queue as PortalTrafficItem[]).splice(0);

  // Late ACK arrives for the exact same id: updates in place, ZERO second motion.
  const ackedItem: PortalTrafficItem = {
    ...wokenItem,
    delivery_state: "acknowledged",
    acknowledged_at: "2026-12-13T10:05:00Z",
    updated_at: "2026-12-13T10:05:00Z"
  };
  expect(Portal.applyEvent(state, { launch: "L1", rev: 3, kind: "traffic", payload: { item: ackedItem } })).toBe("applied");
  expect((state.traffic as PortalTrafficItem[])).toHaveLength(1);
  expect((state.traffic as PortalTrafficItem[])[0]!.delivery_state).toBe("acknowledged");
  expect((state.traffic_motion_queue as PortalTrafficItem[])).toHaveLength(0);

  // Legacy unroutable item (routable: false) enters history without queueing map motion.
  const legacyItem: PortalTrafficItem = {
    ...wokenItem,
    id: "ka:5", event_seq: 5, route_kind: "keeper_ask", cursor: "5:keeper_ask:ka:5",
    from: { kind: "keeper", inbox: null, alias: "old-k", label: "old-k" },
    to: { kind: "room", room_id: "r1", label: "alpha" },
    delivery_state: "posted", routable: false
  };
  expect(Portal.applyEvent(state, { launch: "L1", rev: 4, kind: "traffic", payload: { item: legacyItem } })).toBe("applied");
  expect((state.traffic as PortalTrafficItem[]).map((i) => i.id)).toEqual(["kd:10", "ka:5"]);
  expect((state.traffic_motion_queue as PortalTrafficItem[])).toHaveLength(0);

  // Removing room r1 prunes its traffic from state immediately.
  expect(Portal.applyEvent(state, { launch: "L1", rev: 5, kind: "removed", payload: { kind: "room", id: "r1" } })).toBe("applied");
  expect((state.traffic as PortalTrafficItem[])).toEqual([]);
});

test("breaks ties deterministically on shared event_seq, refuses unverified caller attribution, and honors unregister and room GC", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-portal-traffic-tie-")));
  const dataDir = path.join(root, "data");
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  let keeperAAlive = true;
  let clockMs = Date.now();
  const service = new TalkingStickService({
    dataDir,
    hostId: HOST,
    now: () => new Date(clockMs),
    processLivenessChecker: (info) => (info.pid === 5601 && !keeperAAlive ? "gone" : "alive"),
    keeperSessionProof: () => true,
    nativeWakeTransport: { deliver: async () => ({ outcome: "steered" }) }
  });
  cleanups.push(() => service.close());

  const dirA = path.join(root, "alpha");
  fs.mkdirSync(dirA, { recursive: true });
  fs.writeFileSync(path.join(dirA, "package.json"), "{}");
  const roomA = service.joinPath({ context_path: dirA, agent_id: "codex:worker-a" });

  const metaA = {
    host_id: HOST, pid: 5601, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-a", harness_host_id: HOST, harness_pid: 5601,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  service.registerKeeper({
    alias: "keeper-a", agent_id: "claude:keeper-a",
    endpoint: { ...metaA, transport: "claude_inbox", address: path.join(root, "keeper-a.sock"), secret: "sa" }
  });
  service.setRoomKeeper({ room_id: roomA.room_id, agent_id: "human:wojtek", alias: "keeper-a" });

  // Unverified caller (wrong pid) asking roomA gets ZERO keeper attribution.
  const unverified = await service.askRoom({
    room_id: roomA.room_id,
    agent_id: "claude:keeper-a",
    process_metadata: { ...metaA, pid: 99999, harness_pid: 99999 },
    to: "room",
    body: "Unverified caller should not be attributed"
  });
  expect(service.listPortalTraffic().items.some((i) => i.event_seq === unverified.event_seq)).toBe(false);

  // Register keeper-b; when keeper-a is temporarily gone, keeper-b resolves a blocker in roomA,
  // creating BOTH keeper_ask (ka:<seq>) AND keeper_delivery (kd:<seq>) on the EXACT same event_seq!
  const metaB = {
    host_id: HOST, pid: 5602, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-b", harness_host_id: HOST, harness_pid: 5602,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  service.registerKeeper({
    alias: "keeper-b", agent_id: "claude:keeper-b",
    endpoint: { ...metaB, transport: "claude_inbox", address: path.join(root, "keeper-b.sock"), secret: "sb" }
  });

  const blocker = service.addBlocker({ room_id: roomA.room_id, agent_id: "codex:worker-a", body: "Need resolution" });
  await service.flushWakes(roomA.room_id);

  keeperAAlive = false;
  clockMs += 1000;
  const resolved = service.sendMessage({
    room_id: roomA.room_id,
    agent_id: "claude:keeper-b",
    process_metadata: metaB,
    resolves: blocker.blocker_id,
    body: "Resolved by outside keeper-b while keeper-a offline"
  });
  keeperAAlive = true;
  await service.flushWakes(roomA.room_id);

  // Page with limit=1 across the exact event_seq tie: kd:<seq> (rank 2) then ka:<seq> (rank 1) then earlier blocker kd.
  const p1 = service.listPortalTraffic({ limit: 1 });
  expect(p1.items).toHaveLength(1);
  expect(p1.items[0]!.id).toBe(`kd:${resolved.event_seq}`);
  expect(p1.has_more).toBe(true);

  const p2 = service.listPortalTraffic({ limit: 1, before: p1.next_before! });
  expect(p2.items).toHaveLength(1);
  expect(p2.items[0]!.id).toBe(`ka:${resolved.event_seq}`);
  expect(p2.has_more).toBe(true);

  const p3 = service.listPortalTraffic({ limit: 1, before: p2.next_before! });
  expect(p3.items).toHaveLength(1);
  expect(p3.items[0]!.route_kind).toBe("keeper_delivery");
  expect(p3.items[0]!.event_type).toBe("blocker_added");
  expect(p3.has_more).toBe(false);

  // Unregister keeper-a -> deletes its keeper_deliveries rows, leaving only keeper-b's ka:<seq>.
  service.unregisterKeeper({
    alias: "keeper-a",
    agent_id: "claude:keeper-a",
    host_id: HOST,
    harness_session_id: metaA.harness_session_id
  });
  const afterUnreg = service.listPortalTraffic();
  expect(afterUnreg.items.map((i) => i.id)).toEqual([`ka:${resolved.event_seq}`]);

  // Leaving the last member after unregistering the keeper triggers room GC -> all remaining traffic is deleted.
  service.leaveRoom({ room_id: roomA.room_id, agent_id: "codex:worker-a" });
  expect(service.listPortalTraffic().items).toEqual([]);
  expect(service.getPortalTrafficItem(`ka:${resolved.event_seq}`)).toBeNull();
});

test("preserves legacy alias-only room messages as non-routable history without guessing current owners", () => {
  const { root, service, makeRoomDir } = makeFixture();
  const dirA = makeRoomDir("alpha");
  const roomA = service.joinPath({ context_path: dirA, agent_id: "codex:worker-a" });

  // Register a current keeper with alias "legacy-k" to ensure we NEVER guess current inbox for a legacy row.
  const meta = {
    host_id: HOST, pid: 5701, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:current-k", harness_host_id: HOST, harness_pid: 5701,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  service.registerKeeper({
    alias: "legacy-k", agent_id: "claude:current-k",
    endpoint: { ...meta, transport: "claude_inbox", address: path.join(root, "current-k.sock"), secret: "s" }
  });
  const currentInbox = service.readKeeperConversation("legacy-k", 1).inbox!;

  // Insert a pre-migration-62 style message_sent row that has only payload.keeper_alias and no traffic_source_keeper.
  const db = (service as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  db.prepare(`INSERT INTO room_events (event_id, room_id, turn_id, event_type, from_agent_id, to_agent_id, created_at, payload_json)
    VALUES (?, ?, ?, 'message_sent', ?, NULL, ?, ?)`)
    .run("ev-legacy-1", roomA.room_id, 1, "claude:old-k", "2026-12-13T09:00:00Z",
      JSON.stringify({ body: "Historical legacy keeper note", delivery_hint: "normal", keeper_alias: "legacy-k" }));

  // Unfiltered history includes the authorized legacy row, marked routable: false with inbox: null and unknown cross_group: null.
  const all = service.listPortalTraffic();
  expect(all.items).toHaveLength(1);
  expect(all.items[0]).toMatchObject({
    route_kind: "keeper_ask",
    from: { kind: "keeper", inbox: null, alias: "legacy-k", label: "legacy-k" },
    to: { kind: "room", room_id: roomA.room_id, label: "alpha" },
    routable: false,
    cross_group: null
  });

  // Filtering by the current holder's opaque inbox MUST NOT match the legacy alias-only row!
  expect(service.listPortalTraffic({ keeper_inbox: currentInbox }).items).toEqual([]);

  // Legacy keeper_deliveries row with NULL event-time keeper_alias keeps alias: null and label: "Keeper"
  // even when keeper_inboxes holds the exact same session under a current alias.
  const inboxRow = (service as unknown as {
    db: { prepare: (sql: string) => { get: (...args: unknown[]) => { inbox_id: string } } };
  }).db.prepare("SELECT inbox_id FROM keeper_inboxes WHERE alias = ?").get("legacy-k");
  db.prepare(`INSERT INTO room_events (event_id, room_id, turn_id, event_type, from_agent_id, to_agent_id, created_at, payload_json)
    VALUES (?, ?, ?, 'blocker_added', ?, NULL, ?, ?)`)
    .run("ev-legacy-kd", roomA.room_id, 1, "codex:worker-a", "2026-12-13T09:05:00Z",
      JSON.stringify({ blocker_id: "B99", body: "Legacy delivery notice" }));
  const legacySeq = (service as unknown as {
    db: { prepare: (sql: string) => { get: (...args: unknown[]) => { event_seq: number } } };
  }).db.prepare("SELECT event_seq FROM room_events WHERE event_id = ?").get("ev-legacy-kd").event_seq;
  db.prepare(`INSERT INTO keeper_deliveries (event_seq, token, room_id, inbox_id, agent_id, harness_session_id, host_id, transport, status, attempted_at, keeper_inbox, keeper_alias)
    VALUES (?, 'tok-legacy-kd', ?, ?, 'claude:current-k', 'harness:current-k', ?, 'claude_inbox', 'woken', '2026-12-13T09:05:01Z', ?, NULL)`)
    .run(legacySeq, roomA.room_id, inboxRow.inbox_id, HOST, currentInbox);
  const legacyKd = service.getPortalTrafficItem(`kd:${legacySeq}`);
  expect(legacyKd).toMatchObject({
    id: `kd:${legacySeq}`,
    to: { kind: "keeper", inbox: currentInbox, alias: null, label: "Keeper" },
    routable: true,
    cross_group: false
  });
});

test("preserves event-time cross_group across room reassignment and emits SSE replay vs first-confirm vs woken->ACK vs removal accurately", async () => {
  const { root, dataDir, service, makeRoomDir, wakes, advanceClock, setWakeOutcome } = makeFixture();
  const dirA = makeRoomDir("alpha");
  const dirB = makeRoomDir("beta");
  const roomA = service.joinPath({ context_path: dirA, agent_id: "codex:worker-a" });
  const roomB = service.joinPath({ context_path: dirB, agent_id: "codex:worker-b" });

  const metaA = {
    host_id: HOST, pid: 5801, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-a", harness_host_id: HOST, harness_pid: 5801,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  const addrA = path.join(root, "keeper-a.sock");
  service.registerKeeper({
    alias: "keeper-a", agent_id: "claude:keeper-a",
    endpoint: { ...metaA, transport: "claude_inbox", address: addrA, secret: "sa" }
  });
  service.setRoomKeeper({ room_id: roomA.room_id, agent_id: "human:wojtek", alias: "keeper-a" });

  const metaB = {
    host_id: HOST, pid: 5802, process_started_at: "2026-12-13T10:00:00Z",
    harness_session_id: "harness:keeper-b", harness_host_id: HOST, harness_pid: 5802,
    harness_process_started_at: "2026-12-13T10:00:00Z"
  };
  service.registerKeeper({
    alias: "keeper-b", agent_id: "claude:keeper-b",
    endpoint: { ...metaB, transport: "claude_inbox", address: path.join(root, "keeper-b.sock"), secret: "sb" }
  });
  service.setRoomKeeper({ room_id: roomB.room_id, agent_id: "human:wojtek", alias: "keeper-b" });

  // 1. Cross-group ask while roomB is tended by keeper-b -> cross_group: true.
  const crossAsk = await service.askRoom({
    room_id: roomB.room_id, agent_id: "claude:keeper-a", process_metadata: metaA,
    to: "room", body: "Cross-group before reassignment"
  });
  expect(service.getPortalTrafficItem(`ka:${crossAsk.event_seq}`)?.cross_group).toBe(true);

  // Reassign roomB from keeper-b to keeper-a: historical item MUST remain cross_group: true!
  service.setRoomKeeper({ room_id: roomB.room_id, agent_id: "human:wojtek", alias: "keeper-a" });
  expect(service.getPortalTrafficItem(`ka:${crossAsk.event_seq}`)?.cross_group).toBe(true);

  // New ask from keeper-a to roomB (now kept by keeper-a) -> cross_group: false!
  advanceClock();
  const sameGroupAsk = await service.askRoom({
    room_id: roomB.room_id, agent_id: "claude:keeper-a", process_metadata: metaA,
    to: "room", body: "Same-group after reassignment"
  });
  expect(service.getPortalTrafficItem(`ka:${sameGroupAsk.event_seq}`)?.cross_group).toBe(false);

  // Unassigned room asked by keeper-a -> cross_group: false (no badge for unassigned).
  const dirC = makeRoomDir("gamma");
  const roomC = service.joinPath({ context_path: dirC, agent_id: "codex:worker-c" });
  advanceClock();
  const unassignedAsk = await service.askRoom({
    room_id: roomC.room_id, agent_id: "claude:keeper-a", process_metadata: metaA,
    to: "room", body: "Ask into unassigned room"
  });
  expect(service.getPortalTrafficItem(`ka:${unassignedAsk.event_seq}`)?.cross_group).toBe(false);

  // 2. Pre-baseline woken delivery + pre-baseline queued delivery, then start portal stream.
  setWakeOutcome(() => "steered");
  service.addBlocker({ room_id: roomA.room_id, agent_id: "codex:worker-a", body: "Already woken blocker" });
  await service.flushWakes(roomA.room_id);
  const wokenToken = extractAckToken(wakes[wakes.length - 1]!.text);

  setWakeOutcome(() => "queued");
  service.addBlocker({ room_id: roomA.room_id, agent_id: "codex:worker-a", body: "Queued blocker awaiting first ACK" });
  await service.flushWakes(roomA.room_id);
  const queuedToken = extractAckToken(wakes[wakes.length - 1]!.text);

  const { portal, port, host, token } = await startPortal(dataDir);
  const sse = await connectSse(port, host, token);
  cleanups.push(() => sse.close());
  const revBefore = portal.stream.currentRev;

  // Late ACK on already-woken blocker -> SSE traffic with animate: false (status update only, no motion!).
  advanceClock();
  service.acknowledgeNativeDelivery({
    token: wokenToken, agent_id: "claude:keeper-a",
    harness_session_id: metaA.harness_session_id, host_id: HOST
  });
  portal.stream.syncNow();
  const wokenAckEnv = await sse.waitFor((env) =>
    env.kind === "traffic" && (env.payload as { item: PortalTrafficItem }).item.summary.includes("Already woken blocker")
  );
  expect((wokenAckEnv.payload as { animate: boolean; item: PortalTrafficItem })).toMatchObject({
    animate: false,
    item: { delivery_state: "acknowledged" }
  });

  // First ACK on queued blocker -> SSE traffic with animate: true (first confirmation!).
  advanceClock();
  service.acknowledgeNativeDelivery({
    token: queuedToken, agent_id: "claude:keeper-a",
    harness_session_id: metaA.harness_session_id, host_id: HOST
  });
  portal.stream.syncNow();
  const queuedAckEnv = await sse.waitFor((env) =>
    env.kind === "traffic" && (env.payload as { item: PortalTrafficItem }).item.summary.includes("Queued blocker awaiting first ACK")
  );
  expect((queuedAckEnv.payload as { animate: boolean; item: PortalTrafficItem })).toMatchObject({
    animate: true,
    item: { delivery_state: "acknowledged" }
  });

  // Reconnect with after=revBefore receives buffered traffic marked replay: true, animate: false!
  const replayEvents: PortalStreamEnvelope[] = [];
  const unsubReplay = portal.stream.subscribe({
    after: revBefore,
    launch: portal.stream.launch,
    allowedData: resolveBuiltinThemeByName("orrery").allowedData,
    onEvent: (env) => replayEvents.push(env)
  });
  unsubReplay();
  const replayedQueued = replayEvents.find((env) =>
    env.kind === "traffic" && (env.payload as { item: PortalTrafficItem }).item.summary.includes("Queued blocker awaiting first ACK")
  );
  expect(replayedQueued).toBeTruthy();
  expect(replayedQueued!.payload).toMatchObject({ replay: true, animate: false });

  // Unregister keeper-a -> emits traffic_removed for deleted keeper_deliveries so connected clients drop them.
  const deletedId = (queuedAckEnv.payload as { item: PortalTrafficItem }).item.id;
  service.unregisterKeeper({
    alias: "keeper-a", agent_id: "claude:keeper-a",
    host_id: HOST, harness_session_id: metaA.harness_session_id
  });
  portal.stream.syncNow();
  const removedEnv = await sse.waitFor((env) =>
    env.kind === "traffic_removed" && (env.payload as { id: string }).id === deletedId
  );
  expect(removedEnv.payload).toEqual({ id: deletedId });
});

test("connected portal.js drops deleted rows on empty GET, merges monotonically during in-flight GET, preserves lower-seq arrivals, suppresses replay/status-update motion, and reports initial GET failure", async () => {
  const scriptPath = path.resolve(process.cwd(), "themes/portal.js");
  const code = fs.readFileSync(scriptPath, "utf8");
  const storage = new Map<string, string>([["rooms.portal.token", "tok-1"]]);

  const deferredTraffic: Array<{
    resolve: (res: { status: number; ok: boolean; headers: { get: (k: string) => string | null }; json: () => Promise<unknown> }) => void;
    reject: (err: Error) => void;
  }> = [];
  let failNextTraffic = false;

  const fetchMock = (url: string) => {
    if (url === "/api/v1/meta") {
      return Promise.resolve({
        status: 200, ok: true, headers: { get: () => "orrery" },
        json: async () => ({ theme: { name: "orrery", uses: { actions: [] }, optional: { actions: [] } }, catalogue: { actions: [] }, themes: [] })
      });
    }
    if (url === "/api/v1/snapshot") {
      return Promise.resolve({
        status: 200, ok: true, headers: { get: () => "orrery" },
        json: async () => ({ launch: "L1", rev: 1, rooms: [{ id: "r1", name: "alpha" }], keepers: [{ alias: "k1", inbox: "a".repeat(64) }] })
      });
    }
    if (url.startsWith("/api/v1/traffic")) {
      if (failNextTraffic) {
        failNextTraffic = false;
        return Promise.resolve({
          status: 500, ok: false, headers: { get: () => "orrery" },
          json: async () => ({ ok: false })
        });
      }
      return new Promise((resolve, reject) => { deferredTraffic.push({ resolve, reject }); });
    }
    if (url.startsWith("/api/v1/events")) {
      return new Promise(() => { /* hold SSE open cleanly */ });
    }
    return Promise.reject(new Error(`Unexpected fetch ${url}`));
  };

  const sandbox: Record<string, unknown> = {
    globalThis: {},
    Map, Set, Array, Object, Number, String, Boolean, Date, Math, JSON, Error, RegExp, URLSearchParams, Promise,
    crypto: { getRandomValues: (arr: Uint8Array) => arr.fill(3) },
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); }
    },
    fetch: fetchMock,
    setTimeout, clearTimeout
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  const Portal = sandbox.RoomsPortal as {
    connect: (handlers: Record<string, unknown>) => {
      state: Record<string, unknown>;
      loadTraffic: (opts?: Record<string, unknown>) => Promise<unknown>;
      takeTrafficMotion: () => PortalTrafficItem[];
      stop: () => void;
    };
    applyEvent: (s: Record<string, unknown>, env: Record<string, unknown>) => string;
  };

  // First test failed initial GET -> sets traffic_error and leaves traffic_loaded false.
  failNextTraffic = true;
  const conn = Portal.connect({ traffic: true, theme: "orrery", onChange: () => {}, onStatus: () => {} });
  cleanups.push(() => conn.stop());
  await new Promise((r) => setTimeout(r, 25));
  expect(conn.state.traffic_loaded).toBe(false);
  expect(conn.state.traffic_error).toBe("HTTP 500");

  const mkItem = (seq: number, state: "woken" | "acknowledged"): PortalTrafficItem => ({
    id: `kd:${seq}`, event_seq: seq, route_kind: "keeper_delivery", cursor: `${seq}:keeper_delivery:kd:${seq}`,
    at: "2026-12-13T10:00:00Z", updated_at: "2026-12-13T10:00:01Z",
    room_id: "r1", event_type: "blocker_added",
    from: { kind: "room", room_id: "r1", label: "alpha" },
    to: { kind: "keeper", inbox: "a".repeat(64), alias: "k1", label: "k1" },
    actor: "codex:1", summary: `Item ${seq}`, body: `Item ${seq}`,
    delivery_state: state, attempted_at: "2026-12-13T10:00:01Z",
    acknowledged_at: state === "acknowledged" ? "2026-12-13T10:01:00Z" : null,
    request_id: null, routable: true, cross_group: false
  });

  // Start an in-flight GET /api/v1/traffic.
  const load1 = conn.loadTraffic({ limit: 50 });
  expect(deferredTraffic).toHaveLength(1);

  // While GET is in flight: SSE delivers ACK for kd:90 (animate: false), a lower-seq live confirmation kd:10 (animate: true),
  // a replayed backlog item kd:50 (replay: true, animate: false), and deletes kd:70 via traffic_removed.
  Portal.applyEvent(conn.state, { launch: "L1", rev: 2, kind: "traffic", payload: { item: mkItem(90, "acknowledged"), animate: false } });
  Portal.applyEvent(conn.state, { launch: "L1", rev: 3, kind: "traffic", payload: { item: mkItem(10, "woken"), animate: true } });
  Portal.applyEvent(conn.state, { launch: "L1", rev: 4, kind: "traffic", payload: { item: mkItem(50, "woken"), replay: true, animate: false } });
  Portal.applyEvent(conn.state, { launch: "L1", rev: 5, kind: "traffic_removed", payload: { id: "kd:70" } });

  // Only kd:10 (first live confirmation) should have queued motion; neither status-update kd:90 nor replay kd:50 animates!
  expect(conn.takeTrafficMotion().map((i) => i.id)).toEqual(["kd:10"]);

  // Delayed GET now resolves with stale woken kd:90 and already-removed kd:70.
  deferredTraffic.shift()!.resolve({
    status: 200, ok: true, headers: { get: () => "orrery" },
    json: async () => ({ items: [mkItem(90, "woken"), mkItem(70, "woken")], has_more: false, next_before: null })
  });
  await load1;

  const afterMerge = conn.state.traffic as PortalTrafficItem[];
  // kd:90 must stay acknowledged (no rollback to woken), kd:10 lower-seq arrival preserved, kd:70 NOT resurrected!
  expect(afterMerge.map((i) => `${i.id}:${i.delivery_state}`)).toEqual(["kd:90:acknowledged", "kd:50:woken", "kd:10:woken"]);
  expect(conn.state.traffic_loaded).toBe(true);
  expect(conn.state.traffic_error).toBeNull();

  // Subsequent empty GET drops all deleted rows (even when maxLoadedSeq === 0).
  const load2 = conn.loadTraffic({ limit: 50 });
  deferredTraffic.shift()!.resolve({
    status: 200, ok: true, headers: { get: () => "orrery" },
    json: async () => ({ items: [], has_more: false, next_before: null })
  });
  await load2;
  expect(conn.state.traffic).toEqual([]);
});

test("Orrery polish pins non-duplicated unknown Keeper label, snippet Escape close, cap-seat glide lockstep, and keeper-picker help", () => {
  const themeJs = fs.readFileSync(path.resolve(process.cwd(), "themes/orrery/theme.js"), "utf8");
  const themeCss = fs.readFileSync(path.resolve(process.cwd(), "themes/orrery/theme.css"), "utf8");
  const pickerHelp = fs.readFileSync(path.resolve(process.cwd(), "scripts/try/keeper-picker.sh"), "utf8");

  // 1. trafficEndpointText must not double-prefix unknown legacy "Keeper" labels.
  const fnMatch = /function trafficEndpointText\(endpoint\) \{[\s\S]*?\n  \}/.exec(themeJs);
  expect(fnMatch).toBeTruthy();
  const trafficEndpointText = vm.runInNewContext(`(${fnMatch![0]})`) as (e: unknown) => string;
  expect(trafficEndpointText({ kind: "keeper", alias: null, label: "Keeper" })).toBe("Keeper");
  expect(trafficEndpointText({ kind: "keeper", alias: "atlas", label: "atlas" })).toBe("Keeper atlas");
  expect(trafficEndpointText({ kind: "room", label: "infra" })).toBe("Room infra");
  expect(trafficEndpointText({ kind: "room", label: "Room" })).toBe("Room");

  // 2. Snippet dialog closes on Escape directly (even from search input) without leaking.
  expect(themeJs).toMatch(/dialog\.addEventListener\("keydown"[\s\S]*?event\.key === "Escape"[\s\S]*?dialog\.close\(\)/);

  // 3. cap-seats and map-alert glide with room-orb and keep CSS glide vars.
  expect(themeJs).toContain("prepGlide(seats, from, toX, toY);");
  expect(themeJs).toContain("prepGlide(marker, from, toX, toY);");
  expect(themeCss).toContain(".cap-seats.is-glide-prep");
  expect(themeCss).toContain(".map-alert.is-glide-prep");
  expect(themeCss).toContain("calc(-50% + var(--glide-x, 0px))");
  expect(themeCss).toContain("calc(var(--orb-d) * .38 - 17px + var(--glide-x, 0px))");
  expect(themeCss).toContain("calc(var(--orb-d) * -.38 - 17px + var(--glide-x, 0px))");

  // 4. Traffic panel uses high-contrast night-ink surface with dynamic dock clearance.
  expect(themeCss).toMatch(/\.traffic-panel \{[\s\S]*?top: var\(--traffic-top, 64px\);[\s\S]*?bottom: var\(--traffic-bottom, 16px\);[\s\S]*?background: #0c1726;/);

  // 5. scripts/try/keeper-picker.sh help documents impact preview, visible-only y confirm, Esc, and clipped resize.
  expect(pickerHelp).toContain("Enter opens the impact preview");
  expect(pickerHelp).toContain("Only pressing y while the complete preview is visible");
  expect(pickerHelp).toContain("Esc cancels");
  expect(pickerHelp).toContain("40x10");
});
