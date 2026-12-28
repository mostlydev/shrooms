import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createBatchProcessInspector, getCurrentProcessStartedAt } from "../src/process-utils.js";
import { TalkingStickService } from "../src/service.js";
import { prepareServerRoot } from "../src/server/root.js";
import { ServerStore } from "../src/server/state.js";
import { serverPaths } from "../src/server/run.js";
import { acquireOwnerLock, SERVER_CONTROL_CAPABILITIES } from "../src/server/daemon.js";
import { createPortalServer } from "../src/portal/server.js";
import { resolveBuiltinThemeByName } from "../src/portal/theme.js";
import { readPortalProfile, readPortalSnapshot } from "../src/portal-model.js";
import { listServerKeepers } from "../src/keeper-server.js";

const HOST = "g65-test-host";
const AT = "2026-12-28T18:00:00.000Z";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* best effort */ }
  }
});

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shrooms-g65-test-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, dataDir };
}

function rawRequest(port: number, opts: {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: opts.method ?? "GET",
      path: opts.path,
      headers: opts.headers
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

describe("G65 PR-1: non-blocking portal actions and fast fleet snapshot", () => {
  test("createBatchProcessInspector is lazy (0 ps until first inspect), batches live PIDs in one ps call, skips ESRCH, and returns unknown on sandboxed ps", () => {
    const calls: string[][] = [];
    const lstart = "Mon Dec 28 12:00:00 2026";
    const inspector = createBatchProcessInspector([101, 102, 103, 102, 999], {
      platform: "darwin",
      processExists: (pid) => pid !== 999,
      execFile: (_file, args) => {
        calls.push([...args]);
        return [
          `101 1 ${lstart} node worker-a`,
          `102 1 ${lstart} node worker-b`
          // 103 omitted while still existing -> must yield undefined (unknown), never null (gone)
        ].join("\n") + "\n";
      }
    });

    // Zero subprocess work before any PID is actually inspected.
    expect(calls).toHaveLength(0);
    expect(inspector.inspect(999)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("101,102,103");
    expect(inspector.inspect(101)).toEqual({ pid: 101, ppid: 1, startTime: lstart, command: "node worker-a" });
    expect(inspector.inspect(102)).toEqual({ pid: 102, ppid: 1, startTime: lstart, command: "node worker-b" });
    expect(inspector.inspect(103)).toBeUndefined();
    expect(calls).toHaveLength(1);

    // Blocked/sandboxed ps must yield undefined (unknown), never null (gone).
    const blocked = createBatchProcessInspector([201, 202], {
      platform: "darwin",
      processExists: () => true,
      execFile: () => { throw new Error("EPERM"); }
    });
    expect(blocked.inspect(201)).toBeUndefined();
    expect(blocked.inspect(202)).toBeUndefined();
  });

  test("readPortalProfile does not preload process liveness for idle cursor polls", () => {
    const { root, dataDir } = makeFixture();
    const roomDir = path.join(root, "room-idle");
    fs.mkdirSync(roomDir);
    const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
    cleanups.push(() => service.close());
    const room = service.openRoom({ context_path: roomDir });
    service.joinPath({
      agent_id: "claude:idle-1",
      context_path: roomDir,
      process_metadata: {
        host_id: HOST, pid: process.pid, process_started_at: getCurrentProcessStartedAt() ?? "live",
        harness_host_id: HOST, harness_pid: process.pid, harness_process_started_at: getCurrentProcessStartedAt() ?? "live",
        session_kind: "harness_cli", display_name: "idle-1", harness_name: "claude",
        harness_session_id: "harness:idle-1"
      }
    });

    service.sendMessage({ room_id: room.room_id, agent_id: "claude:idle-1", body: "cursor check" });

    let inspectCalls = 0;
    const customInspector = {
      inspect: () => { inspectCalls++; return undefined; }
    };
    const events = readPortalProfile(dataDir, (svc) => svc ? svc.getHostEvents({ after_event_seq: 0, limit: 10 }) : [], { inspector: customInspector });
    expect(events.some((e) => e.room_id === room.room_id)).toBe(true);
    expect(inspectCalls).toBe(0);

    // Default readPortalProfile (without batchProcessLiveness) must succeed quickly without running ps.
    const t0 = performance.now();
    const cursor = readPortalProfile(dataDir, (svc) => svc ? svc.getHostEventCursor() : 0);
    expect(cursor).toBeGreaterThan(0);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("mutating portal actions respond before deferred SSE syncNow and read-only actions never call syncNow", async () => {
    const { root, dataDir } = makeFixture();
    const roomDir = path.join(root, "room-1");
    fs.mkdirSync(roomDir);
    const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
    cleanups.push(() => service.close());
    const room = service.openRoom({ context_path: roomDir });
    const srvRoot = prepareServerRoot(dataDir);
    const store = new ServerStore(path.join(srvRoot.dir, "server.sqlite"));
    cleanups.push(() => store.close());
    const paths = serverPaths(srvRoot.dir);
    const startedAt = getCurrentProcessStartedAt() ?? "live";
    const releaseLock = acquireOwnerLock(paths.lock, {
      pid: process.pid,
      process_started_at: startedAt,
      socket_path: paths.legacySocket,
      capabilities: [...SERVER_CONTROL_CAPABILITIES, "worker_model", "worker_model_claude", "model_plans", "model_catalog_v1"]
    }, () => "alive");
    cleanups.push(releaseLock);

    store.addWorker({
      worker_id: "w-1", harness: "claude", cwd: roomDir,
      permissions: { harness: "claude", mode: "default" }, env: []
    }, "human:operator", AT);
    store.hold("w-1", "crash_loop", AT);
    store.updateWorkerModelCatalog("w-1", {
      models: [
        { id: "m1", label: "M1", applies_live: true },
        { id: "m2", label: "M2", applies_live: true }
      ],
      default_model: "m1",
      capabilities: { timing: "when_idle", refresh_mode: "live", effort: "unsupported", reset: "native" },
      fetched_at: AT
    });

    const portal = await createPortalServer({
      dataDir,
      port: 0,
      theme: resolveBuiltinThemeByName("orrery"),
      streamOptions: { eventPollMs: 60_000, modelPollMs: 60_000 }
    });
    cleanups.push(() => portal.close());

    const headers = {
      Host: portal.host,
      Origin: portal.url,
      "X-Portal-Token": portal.token,
      "X-Portal-Theme": "orrery",
      "Content-Type": "application/json"
    };

    // Attach an SSE subscriber so deferred sync is scheduled.
    const sseEvents: Array<{ kind: string }> = [];
    const unsub = portal.stream.subscribe({
      allowedData: new Set(["rooms", "messages", "workers", "needs", "keepers", "sets", "shared_goals"]),
      onEvent: (ev) => { sseEvents.push({ kind: ev.kind }); }
    });
    cleanups.push(unsub);

    const order: string[] = [];
    const origSync = portal.stream.syncNow.bind(portal.stream);
    const syncSpy = vi.spyOn(portal.stream, "syncNow").mockImplementation(() => {
      order.push("syncNow");
      origSync();
    });

    // 1. room.message responds HTTP 200 BEFORE deferred syncNow runs.
    const msgRes = await rawRequest(portal.port, {
      method: "POST",
      path: "/api/v1/actions/room.message",
      headers,
      body: JSON.stringify({ request_id: "g65-msg-1", args: { room_id: room.room_id, body: "fast reply" } })
    });
    order.push("http_reply_msg");
    expect(msgRes.status).toBe(200);
    expect(order[0]).toBe("http_reply_msg");

    await vi.waitFor(() => {
      expect(order).toEqual(["http_reply_msg", "syncNow"]);
    }, { timeout: 1000 });
    expect(sseEvents.some((e) => e.kind === "message")).toBe(true);

    // 2. worker.resume responds HTTP 200 BEFORE deferred syncNow runs.
    order.length = 0;
    syncSpy.mockClear();
    const resRes = await rawRequest(portal.port, {
      method: "POST",
      path: "/api/v1/actions/worker.resume",
      headers,
      body: JSON.stringify({ request_id: "g65-res-1", args: { worker_id: "w-1" } })
    });
    order.push("http_reply_resume");
    expect(resRes.status).toBe(200);
    expect(order[0]).toBe("http_reply_resume");

    await vi.waitFor(() => {
      expect(order).toEqual(["http_reply_resume", "syncNow"]);
    }, { timeout: 1000 });

    // 3. Read-only models.preview never schedules syncNow.
    syncSpy.mockClear();
    const prevRes = await rawRequest(portal.port, {
      method: "POST",
      path: "/api/v1/actions/models.preview",
      headers,
      body: JSON.stringify({ request_id: "g65-prev-1", args: { scope: { worker: "w-1" }, edit: { model: "m2" } } })
    });
    expect(prevRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(syncSpy).not.toHaveBeenCalled();

    // 4. Dropped client connection mid-request still schedules deferred syncNow so other SSE subscribers stay in sync.
    syncSpy.mockClear();
    sseEvents.length = 0;
    let releaseSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      const origSend = TalkingStickService.prototype.sendMessageAndWake;
      vi.spyOn(TalkingStickService.prototype, "sendMessageAndWake").mockImplementationOnce(async function (this: TalkingStickService, ...args) {
        resolve();
        await new Promise<void>((r) => { releaseSend = r; });
        return origSend.apply(this, args);
      });
    });
    const droppedReq = http.request({
      host: "127.0.0.1",
      port: portal.port,
      method: "POST",
      path: "/api/v1/actions/room.message",
      headers
    });
    droppedReq.on("error", () => { /* expected ECONNRESET after client abort */ });
    droppedReq.end(JSON.stringify({ request_id: "g65-msg-drop", args: { room_id: room.room_id, body: "survives client drop" } }));

    await sendStarted;
    droppedReq.destroy();
    await new Promise((r) => setTimeout(r, 25));
    releaseSend();

    await vi.waitFor(() => {
      expect(syncSpy).toHaveBeenCalled();
      expect(sseEvents.some((e) => e.kind === "message")).toBe(true);
    }, { timeout: 1000 });
  });

  test("20-room / 70-worker fleet snapshot and listServerKeepers avoid redundant subprocess work", () => {
    const { root, dataDir } = makeFixture();
    const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
    cleanups.push(() => service.close());
    const srvRoot = prepareServerRoot(dataDir);
    const store = new ServerStore(path.join(srvRoot.dir, "server.sqlite"));
    cleanups.push(() => store.close());
    const paths = serverPaths(srvRoot.dir);
    const startedAt = getCurrentProcessStartedAt() ?? "live";
    const releaseLock = acquireOwnerLock(paths.lock, {
      pid: process.pid,
      process_started_at: startedAt,
      socket_path: paths.legacySocket,
      capabilities: [...SERVER_CONTROL_CAPABILITIES]
    }, () => "alive");
    cleanups.push(releaseLock);

    for (let r = 0; r < 20; r++) {
      const dir = path.join(root, `room-${String(r + 1).padStart(2, "0")}`);
      fs.mkdirSync(dir);
      service.openRoom({ context_path: dir });
      const count = r < 10 ? 4 : 3;
      for (let w = 0; w < count; w++) {
        const wid = `w-${r + 1}-${w + 1}`;
        store.addWorker({
          worker_id: wid, harness: "claude", cwd: dir,
          permissions: { harness: "claude", mode: "default" }, env: []
        }, "human:operator", AT);
        if (r >= 17) {
          store.hold(wid, "crash_loop", AT);
        } else {
          store.recordGeneration({
            worker_id: wid, generation: 1, pid: process.pid, pgid: process.pid,
            process_started_at: startedAt, session_id: `sess-${wid}`, state: "idle", started_at: AT
          });
        }
        service.joinPath({
          agent_id: `claude:${wid}`,
          context_path: dir,
          process_metadata: {
            host_id: HOST, pid: process.pid, process_started_at: startedAt,
            harness_host_id: HOST, harness_pid: process.pid, harness_process_started_at: startedAt,
            session_kind: "harness_cli", display_name: wid, harness_name: "claude",
            harness_session_id: `harness:sess-${wid}`
          }
        });
      }
    }

    const tKeep = performance.now();
    expect(listServerKeepers(dataDir)).toEqual([]);
    const keepMs = performance.now() - tKeep;

    const tSnap = performance.now();
    const snap = readPortalSnapshot(dataDir);
    const snapMs = performance.now() - tSnap;

    expect(snap.rooms).toHaveLength(20);
    expect(snap.workers).toHaveLength(70);
    expect(keepMs).toBeLessThan(100);
    expect(snapMs).toBeLessThan(1500);
  });
});
