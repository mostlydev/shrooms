import { FakeAdapter, FakeHandle } from "./fixtures/server-fake.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import type { KeeperQuestion } from "../src/server/adapters/codex-keeper-session.js";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, expect, test, vi } from "vitest";
import { runCli } from "../src/cli-main.js";
import { openDatabase, resolveDatabasePath } from "../src/db.js";
import { MAX_MESSAGE_BODY_BYTES, MESSAGE_BODY_BYTE_WARNING } from "../src/message-limits.js";
import { createPortalServer, type PortalServerHandle } from "../src/portal/server.js";
import { PortalActions } from "../src/portal/actions.js";
import { Server, SERVER_CONTROL_CAPABILITIES, acquireOwnerLock } from "../src/server/daemon.js";
import type { PortalStreamEnvelope } from "../src/portal/stream.js";
import { discoverSwitchableBuiltinThemes, loadPortalTheme, readLastPortalTheme, resolveBuiltinThemeByName } from "../src/portal/theme.js";
import { TalkingStickService } from "../src/service.js";
import { prepareServerRoot } from "../src/server/root.js";
import { createSystemProcessInspector, getCurrentProcessStartedAt } from "../src/process-utils.js";

import { serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { readBuildInfo } from "../src/build-info.js";
import { PortalUpdater } from "../src/portal/update.js";
import { workerRemovalFingerprint } from "../src/portal/worker-removal.js";
import { updateCheckoutFixture } from "./fixtures/update-checkout.js";

// Use the same wall clock as the portal server when it checks idleRoomTtlMs.
const AT = new Date().toISOString();
const HOST = "fixture-host";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-portal-server-test-")));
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

  const service = new TalkingStickService({ dataDir, hostId: HOST, now: () => new Date(AT) });
  cleanups.push(() => service.close());

  const makeRoomDir = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    return dir;
  };

  return { root, dataDir, serverDir, homeDir, service, makeRoomDir };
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
      res => {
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
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

interface SseClient {
  events: PortalStreamEnvelope[];
  waitFor(predicate: (events: PortalStreamEnvelope[]) => boolean, timeoutMs?: number): Promise<PortalStreamEnvelope[]>;
  close(): Promise<void>;
}

function connectSse(
  port: number,
  token: string,
  query = "",
  extraHeaders: Record<string, string> = {}
): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const events: PortalStreamEnvelope[] = [];
    const waiters: Array<() => void> = [];
    const notify = () => {
      for (const fn of waiters.splice(0)) fn();
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: `/api/v1/events${query}`,
        headers: {
          Host: `127.0.0.1:${port}`,
          "X-Portal-Token": token,
          ...extraHeaders
        }
      },
      res => {
        if (res.statusCode !== 200) {
          reject(new Error(`Expected 200 for SSE, got ${res.statusCode}`));
          res.resume();
          return;
        }
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLines = frame
              .split("\n")
              .filter(line => line.startsWith("data:"))
              .map(line => line.slice(5).trim());
            if (dataLines.length === 0) continue;
            events.push(JSON.parse(dataLines.join("\n")) as PortalStreamEnvelope);
            notify();
          }
        });

        const client: SseClient = {
          events,
          async waitFor(predicate, timeoutMs = 2000) {
            if (predicate(events)) return [...events];
            return await new Promise<PortalStreamEnvelope[]>((resWait, rejWait) => {
              const timer = setTimeout(() => {
                rejWait(new Error(`Timed out waiting for SSE condition. Saw: ${JSON.stringify(events)}`));
              }, timeoutMs);
              const check = () => {
                if (predicate(events)) {
                  clearTimeout(timer);
                  resWait([...events]);
                } else {
                  waiters.push(check);
                }
              };
              waiters.push(check);
            });
          },
          async close() {
            await new Promise<void>(done => {
              if (res.destroyed || req.destroyed) {
                done();
                return;
              }
              res.once("close", () => done());
              req.destroy();
            });
          }
        };
        resolve(client);
      }
    );
    req.on("error", err => {
      // Ignore expected ECONNRESET after client.close().
      if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") {
        reject(err);
      }
    });
    req.end();
  });
}

function captureStdout(): () => string {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
    chunks.push(String(chunk));
    return true;
  });
  return () => chunks.join("");
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function startServer(
  dataDir: string,
  options: Partial<Parameters<typeof createPortalServer>[0]> = {}
): Promise<PortalServerHandle> {
  const handle = await createPortalServer({
    dataDir,
    theme: options.theme ?? resolveBuiltinThemeByName("basic"),
    ...options
  });
  cleanups.push(() => handle.close());
  return handle;
}

test("the served portal snapshot includes message body limits without widening theme data access", async () => {
  const { dataDir } = makeFixture();
  const orrery = resolveBuiltinThemeByName("orrery");
  const portal = await startServer(dataDir, { theme: { ...orrery, allowedData: new Set(["rooms"]) } });
  const response = await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(response.status).toBe(200);
  const snapshot = JSON.parse(response.body);
  expect(snapshot.message_body_limit).toEqual({ max_bytes: MAX_MESSAGE_BODY_BYTES, warn_bytes: MESSAGE_BODY_BYTE_WARNING });
  expect(snapshot.rooms).toEqual([]);
  expect(snapshot).not.toHaveProperty("workers");
  expect(snapshot).not.toHaveProperty("keepers");
});

test("refuses missing/wrong/query token, wrong Host, foreign Origin, and sets strict CSP with no cookies", async () => {
  const { dataDir } = makeFixture();
  const portal = await startServer(dataDir);

  // Missing token -> 401
  for (const endpoint of ["/api/v1/snapshot", "/api/v1/meta", "/api/v1/events", "/api/v1/rooms/r1/messages"]) {
    const res = await rawRequest(portal.port, {
      path: endpoint,
      headers: { Host: portal.host }
    });
    expect(res.status).toBe(401);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("no-store");
  }

  // Wrong token -> 401
  const wrongToken = await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": "0".repeat(64) }
  });
  expect(wrongToken.status).toBe(401);

  // Valid token in query string only -> 401
  const queryToken = await rawRequest(portal.port, {
    path: `/api/v1/snapshot?token=${portal.token}`,
    headers: { Host: portal.host }
  });
  expect(queryToken.status).toBe(401);

  // Valid token via X-Portal-Token and Authorization: Bearer -> 200
  const okDirect = await rawRequest(portal.port, {
    path: "/api/v1/meta",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(okDirect.status).toBe(200);
  expect(JSON.parse(okDirect.body)).toMatchObject({
    api: 1,
    api_versions: [1],
    launch: portal.launch,
    theme: { name: "basic", title: "Basic" },
    catalogue: { actions: expect.arrayContaining([
      { name: "room.message", confirm: false }, { name: "worker.stop", confirm: true }
    ]) }
  });

  const okBearer = await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, Authorization: `Bearer ${portal.token}`, Origin: portal.url }
  });
  expect(okBearer.status).toBe(200);
  expect(okBearer.headers["set-cookie"]).toBeUndefined();

  // Wrong Host header -> 403
  for (const badHost of ["evil.example", `localhost:${portal.port}`, "127.0.0.1:1"]) {
    const badHostApi = await rawRequest(portal.port, {
      path: "/api/v1/snapshot",
      headers: { Host: badHost, "X-Portal-Token": portal.token }
    });
    expect(badHostApi.status).toBe(403);

    const badHostStatic = await rawRequest(portal.port, {
      path: "/",
      headers: { Host: badHost }
    });
    expect(badHostStatic.status).toBe(403);
  }

  // Foreign Origin (including "null" on non-launch routes) -> 403
  for (const badOrigin of ["https://evil.example", "http://127.0.0.1:9999", "null"]) {
    const badOriginApi = await rawRequest(portal.port, {
      path: "/api/v1/snapshot",
      headers: { Host: portal.host, Origin: badOrigin, "X-Portal-Token": portal.token }
    });
    expect(badOriginApi.status).toBe(403);

    const badOriginStatic = await rawRequest(portal.port, {
      path: "/",
      headers: { Host: portal.host, Origin: badOrigin }
    });
    expect(badOriginStatic.status).toBe(403);
  }

  // Cross-site Fetch Metadata -> 403
  const crossSite = await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "Sec-Fetch-Site": "cross-site", "X-Portal-Token": portal.token }
  });
  expect(crossSite.status).toBe(403);

  // Strict CSP and security headers on static theme index
  const indexRes = await rawRequest(portal.port, {
    path: "/",
    headers: { Host: portal.host }
  });
  expect(indexRes.status).toBe(200);
  expect(indexRes.headers["content-type"]).toBe("text/html; charset=utf-8");
  expect(indexRes.headers["set-cookie"]).toBeUndefined();
  expect(indexRes.headers["cache-control"]).toBe("no-store");
  expect(indexRes.headers["x-content-type-options"]).toBe("nosniff");
  expect(indexRes.headers["referrer-policy"]).toBe("no-referrer");
  expect(indexRes.headers["x-frame-options"]).toBe("DENY");
  const csp = String(indexRes.headers["content-security-policy"]);
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("unsafe-inline");
});

test("private launch page is owner-only, single-use, rejects web origins, and expires automatically", async () => {
  const { dataDir } = makeFixture();
  const portal = await startServer(dataDir);

  const launchDir = path.dirname(portal.launchFilePath);
  expect(fs.statSync(launchDir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(portal.launchFilePath).mode & 0o777).toBe(0o600);

  const launchHtml = fs.readFileSync(portal.launchFilePath, "utf8");
  expect(launchHtml).not.toContain(portal.token);
  const codeMatch = /name="code" value="([a-f0-9]+)"/.exec(launchHtml);
  expect(codeMatch).not.toBeNull();
  const code = codeMatch![1]!;

  // Foreign web origin refused; file stays unconsumed
  const badOrigin = await rawRequest(portal.port, {
    method: "POST",
    path: "/launch",
    headers: {
      Host: portal.host,
      Origin: "https://evil.example",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: `code=${code}`
  });
  expect(badOrigin.status).toBe(403);
  expect(fs.existsSync(portal.launchFilePath)).toBe(true);

  // Wrong code refused
  const wrongCode = await rawRequest(portal.port, {
    method: "POST",
    path: "/launch",
    headers: {
      Host: portal.host,
      Origin: "null",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: `code=${"f".repeat(64)}`
  });
  expect(wrongCode.status).toBe(403);
  expect(fs.existsSync(portal.launchFilePath)).toBe(true);

  // Valid exchange from file:// (Origin: null) succeeds once and deletes file
  const ok = await rawRequest(portal.port, {
    method: "POST",
    path: "/launch",
    headers: {
      Host: portal.host,
      Origin: "null",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: `code=${code}`
  });
  expect(ok.status).toBe(200);
  expect(ok.headers["set-cookie"]).toBeUndefined();
  expect(String(ok.headers["content-security-policy"])).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
  expect(ok.body).toContain(`sessionStorage.setItem("rooms.portal.token", "${portal.token}")`);
  expect(fs.existsSync(portal.launchFilePath)).toBe(false);

  // Replay of the same code fails -> 403
  const replay = await rawRequest(portal.port, {
    method: "POST",
    path: "/launch",
    headers: {
      Host: portal.host,
      Origin: "null",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: `code=${code}`
  });
  expect(replay.status).toBe(403);

  // Short TTL deletes unused launch file and invalidates code
  const expiring = await startServer(dataDir, { launchTtlMs: 40 });
  const expCode = /name="code" value="([a-f0-9]+)"/.exec(fs.readFileSync(expiring.launchFilePath, "utf8"))![1]!;
  await sleep(80);
  expect(fs.existsSync(expiring.launchFilePath)).toBe(false);
  const expiredRes = await rawRequest(expiring.port, {
    method: "POST",
    path: "/launch",
    headers: {
      Host: expiring.host,
      Origin: "null",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: `code=${expCode}`
  });
  expect(expiredRes.status).toBe(403);
});

test("enforces theme folder containment, symlink jails, asset allowlist, and API version checks", async () => {
  const { root, dataDir } = makeFixture();
  const outsideSecret = path.join(root, "outside-secret.js");
  fs.writeFileSync(outsideSecret, "console.log('secret');\n");

  // Bad API version theme is refused with a plain message
  const v2Dir = path.join(root, "theme-v2");
  fs.mkdirSync(v2Dir);
  fs.writeFileSync(path.join(v2Dir, "index.html"), "<!doctype html><title>v2</title>");
  fs.writeFileSync(path.join(v2Dir, "theme.json"), JSON.stringify({
    name: "future", title: "Future", api: 2, entry: "index.html",
    uses: { data: ["rooms"], actions: [] }
  }));
  expect(() => loadPortalTheme(v2Dir)).toThrow(/requires portal API v2, but this build serves v1/);

  // Custom theme with limited uses.data, a symlink escaping the folder, and a disallowed .sh file
  const customDir = path.join(root, "theme-custom");
  fs.mkdirSync(path.join(customDir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(customDir, "index.html"), "<!doctype html><title>custom</title>");
  fs.writeFileSync(path.join(customDir, "sub", "ok.js"), "console.log('ok');\n");
  fs.writeFileSync(path.join(customDir, "script.sh"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(customDir, ".env"), "SECRET=1\n");
  fs.symlinkSync(outsideSecret, path.join(customDir, "escape.js"));
  fs.writeFileSync(path.join(customDir, "theme.json"), JSON.stringify({
    name: "minimal", title: "Minimal", api: 1, entry: "index.html",
    uses: { data: ["rooms"], actions: [] }
  }));

  const theme = loadPortalTheme(customDir);
  const portal = await startServer(dataDir, { theme });

  // Allowed asset inside folder works
  const okAsset = await rawRequest(portal.port, {
    path: "/sub/ok.js",
    headers: { Host: portal.host }
  });
  expect(okAsset.status).toBe(200);
  expect(okAsset.body).toContain("console.log('ok')");

  // Traversal, encoded traversal, symlink escape, theme.json, dotfile, disallowed ext -> 403
  for (const badPath of [
    "/../outside-secret.js",
    "/%2e%2e/outside-secret.js",
    "/sub/../../outside-secret.js",
    "/escape.js",
    "/theme.json",
    "/.env",
    "/script.sh"
  ]) {
    const res = await rawRequest(portal.port, {
      path: badPath,
      headers: { Host: portal.host }
    });
    expect(res.status, `expected 403 for ${badPath}`).toBe(403);
  }

  // Missing allowed asset -> 404
  const missing = await rawRequest(portal.port, {
    path: "/missing.js",
    headers: { Host: portal.host }
  });
  expect(missing.status).toBe(404);

  // Declared-data enforcement: snapshot only includes "rooms", and messages endpoint refuses with 403
  const snapRes = await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(snapRes.status).toBe(200);
  const snap = JSON.parse(snapRes.body);
  expect(snap.rooms).toEqual([]);
  expect(snap.needs).toBeUndefined();
  expect(snap.keepers).toBeUndefined();
  expect(snap.keeper_menu).toBeUndefined();
  expect(snap.workers).toBeUndefined();

  const msgRes = await rawRequest(portal.port, {
    path: "/api/v1/rooms/any-room/messages",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(msgRes.status).toBe(403);
  expect(JSON.parse(msgRes.body).code).toBe("undeclared_data");
});

test("checks declared actions, origin, confirmation and request identity before writing", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const room = service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:a" });
  const basic = resolveBuiltinThemeByName("basic");
  const portal = await startServer(dataDir, { theme: {
    ...basic, manifest: { ...basic.manifest, uses: { ...basic.manifest.uses, actions: ["room.message", "worker.stop"] } }
  } });
  const post = (name: string, data: unknown, origin: string | undefined = portal.url, type = "application/json") =>
    rawRequest(portal.port, { method: "POST", path: `/api/v1/actions/${name}`,
      headers: { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": type,
        ...(origin === undefined ? {} : { Origin: origin }) }, body: JSON.stringify(data) });
  const args = { room_id: room.room_id, body: "hello from the portal", to_agent_id: "claude:a" };
  const payload = { request_id: "send-once", args };
  for (const origin of ["null", "https://foreign.example"]) {
    expect((await post("room.message", payload, origin)).status).toBe(403);
  }
  const noOrigin = await rawRequest(portal.port, { method: "POST", path: "/api/v1/actions/room.message",
    headers: { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify(payload) });
  expect(noOrigin.status).toBe(403);
  expect((await post("room.message", payload, portal.url, "text/plain")).status).toBe(415);
  expect((await post("keeper.assign", { request_id: "assign", args: { room_id: room.room_id, alias: null } })).status).toBe(403);
  const unconfirmed = await post("worker.stop", { request_id: "stop", args: { worker_id: "w1" } });
  expect(JSON.parse(unconfirmed.body)).toMatchObject({ ok: false, code: "confirmation_required" });
  const [first, retry] = await Promise.all([post("room.message", payload), post("room.message", payload)]);
  expect(first.status).toBe(200);
  expect(retry.body).toBe(first.body);
  expect((await post("room.message", { ...payload, args: { ...args, body: "changed" } })).status).toBe(409);
  const rows = service.getRecentRoomEvents({ room_id: room.room_id, limit: 20 });
  expect(rows.filter((event) => event.payload?.body === args.body)).toHaveLength(1);
});

test("Orrery Keep confirms only one stale blocker as the operator and leaves the question open", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const context_path = makeRoomDir("resume");
  const agent_id = "claude:fixture";
  const { room_id } = service.joinPath({ context_path, agent_id });
  const resume = () => {
    service.leaveRoom({ room_id, agent_id });
    service.joinPath({ context_path, agent_id, resume_if_idle: true });
  };
  const first = service.addBlocker({ room_id, agent_id, body: "First question" });
  resume();
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  const keep = (blocker_id: string, request_id: string) => rawRequest(portal.port, {
    method: "POST", path: "/api/v1/actions/blocker.confirm",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id, args: { room_id, blocker_id } })
  });
  expect((await keep("ALL", "bulk")).status).toBe(400);
  expect((await keep(first.blocker_id, "keep")).status).toBe(200);
  expect(JSON.parse((await keep(first.blocker_id, "stale")).body)).toMatchObject({ ok: false });
  const events = service.getRecentRoomEvents({ room_id, event_types: ["blocker_confirmed"], limit: 5 });
  expect(events).toMatchObject([{ from_agent_id: expect.stringMatching(/^human:/) }]);
  const second = service.addBlocker({ room_id, agent_id, body: "Second question" });
  resume();
  expect(service.getRoomReconfirmation(room_id).blockers).toEqual([second.blocker_id]);
  expect(service.listBlockers({ room_id })).toHaveLength(2);
});

test("portal commands write blocker, keeper, goal and worker changes through normal state paths", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const cwd = makeRoomDir("alpha");
  const roomId = service.joinPath({ context_path: cwd, agent_id: "claude:fixture" }).room_id;
  const blocker = service.addBlocker({ room_id: roomId, agent_id: "claude:fixture", body: "Choose a sample" });
  const goal = service.addGoal({ room_id: roomId, agent_id: "claude:fixture", brief: "Read sample", completion_criterion: "Checked" });
  const serverDb = serverPaths(prepareServerRoot(dataDir).dir).database;
  const store = new ServerStore(serverDb);
  cleanups.push(() => store.close());
  store.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] },
    "human:operator", AT);
  const basic = resolveBuiltinThemeByName("basic");
  const names = ["blocker.answer", "keeper.assign", "goal.confirm", "goal.close",
    "worker.pause", "worker.resume", "worker.restart", "worker.stop"];
  const portal = await startServer(dataDir, { theme: {
    ...basic, manifest: { ...basic.manifest, uses: { ...basic.manifest.uses, actions: names } }
  } });
  const post = async (name: string, args: unknown, confirmed = false) => {
    const result = await rawRequest(portal.port, { method: "POST", path: `/api/v1/actions/${name}`,
      headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: name, args, ...(confirmed ? { confirmed: true } : {}) }) });
    expect(JSON.parse(result.body)).toMatchObject({ ok: true });
    expect(result.status).toBe(200);
  };
  await post("blocker.answer", { room_id: roomId, blocker_id: blocker.blocker_id, body: "Use the first one" });
  expect(service.listBlockers({ room_id: roomId })).toEqual([]);
  await post("keeper.assign", { room_id: roomId, alias: null });
  expect(service.getRoomKeeper(roomId)).toBeNull();
  await post("goal.confirm", { room_id: roomId, goal_id: goal.goal_id });
  await post("goal.close", { room_id: roomId, goal_id: goal.goal_id, status: "done", evidence: "Checked" });
  expect(service.listGoals({ room_id: roomId, all: true })).toMatchObject([{ goal_id: goal.goal_id, status: "done" }]);
  await post("worker.pause", { worker_id: "w1" }, true);
  expect(store.worker("w1")?.desired).toBe("paused");
  await post("worker.resume", { worker_id: "w1" });
  expect(store.worker("w1")?.desired).toBe("running");
  await post("worker.restart", { worker_id: "w1" }, true);
  expect(store.worker("w1")).toMatchObject({ restart_next: 1, fresh_next: 0 });
  await post("worker.stop", { worker_id: "w1" }, true);
  expect(store.worker("w1")?.desired).toBe("stopped");
});

test("streams private keeper questions and replies and reads them on reload, outside room history", async () => {
  const { dataDir, root, makeRoomDir } = makeFixture();
  const nativeWakes: string[] = [];
  let alive = true;
  const deadPids = new Set<number>();
  const service = new TalkingStickService({
    dataDir, hostId: HOST, keeperSessionProof: () => true,
    processLivenessChecker: (proc) => alive && !deadPids.has(proc.harness_pid ?? proc.pid ?? -1) ? "alive" : "gone",
    nativeWakeTransport: { deliver: request => {
      if (!request.can_send?.()) return { outcome: "failed" };
      nativeWakes.push(request.text);
      return { outcome: "queued" };
    } }
  });
  cleanups.push(() => service.close());
  const keeperId = "claude:private-test";
  const metadata = { harness_session_id: "harness:test-private", host_id: HOST, pid: 5001, process_started_at: AT };
  service.registerKeeper({ alias: "desk", agent_id: keeperId, endpoint: {
    ...metadata, transport: "claude_inbox", address: path.join(root, "fixture.sock"), secret: "fixture-only"
  } });
  const originalInbox = service.readKeeperConversation("desk", 10).inbox;
  expect(originalInbox).toMatch(/^[a-f0-9]{64}$/);
  const room = service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "codex:fixture" });
  const cursor = service.getHostEventCursor();
  const basic = resolveBuiltinThemeByName("basic");
  const portal = await startServer(dataDir, {
    theme: { ...basic, allowedData: new Set([...basic.allowedData, "keeper_messages"]),
      manifest: { ...basic.manifest, uses: { ...basic.manifest.uses, actions: ["keeper.message"] } } },
    streamOptions: { eventPollMs: 15 }
  });
  const stream = await connectSse(portal.port, portal.token);
  cleanups.push(() => stream.close());

  const question = await service.messageKeeper({ alias: "desk", agent_id: "human:operator", body: "Private question" });
  expect(question.delivery_status).toBe("queued");
  expect(nativeWakes).toHaveLength(1);
  expect(nativeWakes[0]).toContain(`tt msg reply ${question.request_id} --stdin`);
  expect(nativeWakes[0]).not.toContain("fixture-only");
  expect(() => service.replyToKeeperConversation({ agent_id: "codex:fixture", request_id: question.request_id, body: "Wrong sender" }))
    .toThrow("No keeper question is available to this session.");
  expect(() => service.replyToKeeperConversation({ agent_id: keeperId, process_metadata: { ...metadata, pid: 5002 },
    request_id: question.request_id, body: "Different process" })).toThrow("No keeper question is available to this session.");
  const reply = service.replyToKeeperConversation({
    agent_id: keeperId, process_metadata: metadata, request_id: question.request_id, body: "Private answer"
  });
  expect(service.getHostEventCursor()).toBe(cursor);
  expect(service.getRecentRoomEvents({ room_id: room.room_id, limit: 20, event_types: ["message_sent"] })).toEqual([]);
  const events = await stream.waitFor(events => events.filter(event => event.kind === "keeper_message").length === 2);
  expect(events.filter(event => event.kind === "keeper_message").map(event => event.payload)).toEqual([
    { alias: "desk", message: expect.objectContaining({ direction: "question", body: "Private question" }) },
    { alias: "desk", message: reply }
  ]);
  const historyPath = "/api/v1/keepers/desk/messages";
  const history = await rawRequest(portal.port, { path: historyPath,
    headers: { Host: portal.host, "X-Portal-Token": portal.token } });
  expect(JSON.parse(history.body)).toMatchObject({ alias: "desk", inbox: originalInbox, messages: [
    { body: "Private question", delivery: "queued", inbox: originalInbox }, { body: "Private answer", inbox: originalInbox }
  ] });
  const page = (cursor: string) => rawRequest(portal.port, { path: historyPath + "?limit=1" + cursor,
    headers: { Host: portal.host, "X-Portal-Token": portal.token } });
  const latest = JSON.parse((await page("")).body);
  expect(latest).toMatchObject({ has_more: true, next_before: reply.seq, messages: [{ body: "Private answer" }] });
  expect(JSON.parse((await page("&before=" + latest.next_before)).body)).toMatchObject({
    has_more: false, next_before: null, messages: [{ body: "Private question", inbox: originalInbox }]
  });
  expect((await page("&before=0")).status).toBe(400);
  const undeclared = await startServer(dataDir);
  const absent = await rawRequest(undeclared.port, { path: historyPath,
    headers: { Host: undeclared.host, "X-Portal-Token": undeclared.token } });
  expect(absent.status).toBe(403);
  alive = false;
  expect(await service.messageKeeper({ alias: "desk", agent_id: "human:operator", body: "Not sent" }))
    .toMatchObject({ delivery_status: "refused" });
  expect(nativeWakes).toHaveLength(1);
  const refusal = await rawRequest(portal.port, { path: "/api/v1/actions/keeper.message", method: "POST",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: "unreachable-keeper", args: { alias: "desk", body: "Unreachable now" } }) });
  expect(refusal.status).toBe(200);
  expect(JSON.parse(refusal.body)).toMatchObject({ ok: true, result: { delivery_status: "refused" } });
  expect(service.getHostEventCursor()).toBe(cursor);

  alive = true;
  deadPids.add(metadata.pid);
  const reattached = service.registerKeeper({ alias: "desk", agent_id: keeperId, endpoint: {
    ...metadata, pid: 5020, transport: "claude_inbox", address: path.join(root, "reattached.sock"), secret: "new-fixture-secret"
  } });
  expect(reattached.reattached).toBe(true);
  expect(service.readKeeperConversation("desk", 10)).toMatchObject({
    inbox: originalInbox, messages: expect.arrayContaining([{ ...reply }])
  });

  // The approved takeover keeps the DB inbox row but changes its conversation.
  service.prepareKeeperTakeover({ alias: "desk", agent_id: "codex:replacement", endpoint: {
    ...metadata, pid: 5030, harness_session_id: "harness:replacement",
    transport: "codex_queue", address: "replacement", secret: null
  } }).commit();
  const replacement = service.readKeeperConversation("desk", 10);
  expect(replacement.inbox).toMatch(/^[a-f0-9]{64}$/);
  expect(replacement.inbox).not.toBe(originalInbox);
  expect(replacement.messages).toEqual([]);
  const empty = await rawRequest(portal.port, { path: historyPath,
    headers: { Host: portal.host, "X-Portal-Token": portal.token } });
  expect(JSON.parse(empty.body)).toMatchObject({ alias: "desk", inbox: replacement.inbox, messages: [] });
  await service.messageKeeper({ alias: "desk", agent_id: "human:operator", body: "For the new keeper" });
  const afterTakeover = await stream.waitFor(events => events.some(event => event.kind === "keeper_message" &&
    (event.payload as { message: { inbox: string | null } }).message.inbox === replacement.inbox));
  const keeperUpdate = afterTakeover.findIndex(event => event.kind === "keeper" &&
    (event.payload as { inbox?: string }).inbox === replacement.inbox);
  const newMessage = afterTakeover.findIndex(event => event.kind === "keeper_message" &&
    (event.payload as { message: { inbox: string | null } }).message.inbox === replacement.inbox);
  expect(keeperUpdate).toBeGreaterThanOrEqual(0);
  expect(newMessage).toBeGreaterThan(keeperUpdate);
});

test("paginates room messages and leaves SQLite databases byte-identical", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const alpha = makeRoomDir("alpha");
  const roomId = service.joinPath({ context_path: alpha, agent_id: "claude:a" }).room_id;
  service.sendMessage({ room_id: roomId, agent_id: "claude:a", body: "one" });
  service.sendMessage({ room_id: roomId, agent_id: "claude:a", body: "two" });
  service.sendMessage({ room_id: roomId, agent_id: "claude:a", body: "three" });

  const roomDbPath = resolveDatabasePath({ dataDir });
  const serverDbPath = serverPaths(prepareServerRoot(dataDir).dir).database;
  service.close();
  new ServerStore(serverDbPath).close();

  const before = [fs.readFileSync(roomDbPath), fs.readFileSync(serverDbPath)];
  const portal = await startServer(dataDir);

  const page1 = await rawRequest(portal.port, {
    path: `/api/v1/rooms/${encodeURIComponent(roomId)}/messages?limit=2`,
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(page1.status).toBe(200);
  const body1 = JSON.parse(page1.body);
  expect(body1.messages.map((m: { body: string }) => m.body)).toEqual(["two", "three"]);
  expect(body1.has_more).toBe(true);
  expect(body1.next_before).toBe(body1.messages[0].seq);

  const page2 = await rawRequest(portal.port, {
    path: `/api/v1/rooms/${encodeURIComponent(roomId)}/messages?limit=2&before=${body1.next_before}`,
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(page2.status).toBe(200);
  const body2 = JSON.parse(page2.body);
  expect(body2.messages.map((m: { body: string }) => m.body)).toEqual(["one"]);
  expect(body2.has_more).toBe(false);
  expect(body2.next_before).toBeNull();

  // Unknown room -> 404
  const unknownRoom = await rawRequest(portal.port, {
    path: "/api/v1/rooms/nonexistent/messages",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  expect(unknownRoom.status).toBe(404);

  // Snapshot and meta also do not touch SQLite
  await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  await rawRequest(portal.port, {
    path: "/api/v1/meta",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });

  expect([fs.readFileSync(roomDbPath), fs.readFileSync(serverDbPath)]).toEqual(before);
});

test("streams live updates, pauses polling when idle, replays exact missed events, and resets on overflow or restart", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const alpha = makeRoomDir("alpha");
  const roomId = service.joinPath({ context_path: alpha, agent_id: "claude:a" }).room_id;

  const portal = await startServer(dataDir, {
    streamOptions: { eventPollMs: 25, modelPollMs: 60, maxBuffer: 6 },
    keepaliveMs: 0
  });

  // 1. Zero polling while nobody is connected (even after /snapshot)
  const snapRes = await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  });
  const snap = JSON.parse(snapRes.body);
  expect(snap.launch).toBe(portal.launch);
  expect(snap.rev).toBe(0);
  expect(portal.stream.isPolling()).toBe(false);
  await sleep(110);
  expect(portal.stream.pollCount).toBe(0);
  expect(portal.stream.isPolling()).toBe(false);

  // 2. Connect SSE client -> live events arrive for message + blocker + room removal
  const client1 = await connectSse(portal.port, portal.token, `?after=${snap.rev}&launch=${portal.launch}`);
  expect(portal.stream.isPolling()).toBe(true);

  const beta = makeRoomDir("beta");
  const betaRoomId = service.openRoom({ context_path: beta }).room_id;
  service.sendMessage({ room_id: roomId, agent_id: "claude:a", body: "live hello" });
  service.addBlocker({ room_id: roomId, agent_id: "claude:a", body: "Need decision" });

  await client1.waitFor(events =>
    events.some(e => e.kind === "message" && (e.payload as { message: { body: string } }).message.body === "live hello") &&
    events.some(e => e.kind === "room" && (e.payload as { id: string }).id === betaRoomId) &&
    events.some(e => e.kind === "needs")
  );

  service.retireUnoccupiedRoom({ room_id: betaRoomId });
  await client1.waitFor(events =>
    events.some(e => e.kind === "removed" &&
      (e.payload as { kind: string; id: string }).kind === "room" &&
      (e.payload as { kind: string; id: string }).id === betaRoomId)
  );
  const lastSeenRev = client1.events.at(-1)!.rev;
  expect(lastSeenRev).toBeGreaterThan(0);

  // 3. Disconnect -> polling stops immediately (zero ticks while idle!)
  await client1.close();
  await sleep(30);
  expect(portal.stream.subscriberCount).toBe(0);
  expect(portal.stream.isPolling()).toBe(false);
  const pollsAtDisconnect = portal.stream.pollCount;
  await sleep(120);
  expect(portal.stream.pollCount).toBe(pollsAtDisconnect);

  // 4. Changes happen while nobody is connected; reconnecting with after+launch gets EXACT missed events
  service.sendMessage({ room_id: roomId, agent_id: "claude:a", body: "missed while away" });
  const client2 = await connectSse(portal.port, portal.token, `?after=${lastSeenRev}&launch=${portal.launch}`);
  const replayed = await client2.waitFor(events =>
    events.some(e => e.kind === "message" && (e.payload as { message: { body: string } }).message.body === "missed while away")
  );
  expect(replayed.every(e => e.kind !== "reset")).toBe(true);
  expect(replayed.every(e => e.rev > lastSeenRev)).toBe(true);
  const beforeOverflowRev = replayed.at(-1)!.rev;
  await client2.close();
  await sleep(30);

  // 5. Overflow past maxBuffer (6) -> client returning too late gets reset
  for (let i = 1; i <= 8; i++) {
    service.sendMessage({ room_id: roomId, agent_id: "claude:a", body: `burst-${i}` });
  }
  const clientLate = await connectSse(portal.port, portal.token, `?after=${beforeOverflowRev}&launch=${portal.launch}`);
  const lateEvents = await clientLate.waitFor(events => events.length >= 1);
  expect(lateEvents[0]).toMatchObject({ api: 1, launch: portal.launch, kind: "reset", payload: null });
  await clientLate.close();

  // 6. Resume without launch (bare ?after, Last-Event-ID, or CLI launch=null) emits reset
  const bareAfter = await connectSse(portal.port, portal.token, `?after=${beforeOverflowRev}`);
  const bareAfterEvents = await bareAfter.waitFor(events => events.length >= 1);
  expect(bareAfterEvents[0]).toMatchObject({ api: 1, launch: portal.launch, kind: "reset", payload: null });
  await bareAfter.close();

  const lastEventIdOnly = await connectSse(portal.port, portal.token, "", { "Last-Event-ID": String(portal.stream.currentRev) });
  const lastEventIdEvents = await lastEventIdOnly.waitFor(events => events.length >= 1);
  expect(lastEventIdEvents[0]).toMatchObject({ api: 1, launch: portal.launch, kind: "reset", payload: null });
  await lastEventIdOnly.close();

  const cliLaunch = await connectSse(portal.port, portal.token, "?after=0&launch=null");
  const cliLaunchEvents = await cliLaunch.waitFor(events => events.length >= 1);
  expect(cliLaunchEvents[0]).toMatchObject({ api: 1, launch: portal.launch, kind: "reset", payload: null });
  await cliLaunch.close();

  // 7. Portal restart (new launch id) -> client with old launch id gets reset
  const restarted = await startServer(dataDir, {
    streamOptions: { eventPollMs: 25, modelPollMs: 60 },
    keepaliveMs: 0
  });
  expect(restarted.launch).not.toBe(portal.launch);
  const clientAfterRestart = await connectSse(restarted.port, restarted.token, `?after=0&launch=${portal.launch}`);
  const restartEvents = await clientAfterRestart.waitFor(events => events.length >= 1);
  expect(restartEvents[0]).toMatchObject({ api: 1, launch: restarted.launch, kind: "reset", payload: null });
  await clientAfterRestart.close();
});

test("CLI supports --themes, --print, and refuses to start rooms portal inside an agent session", async () => {
  const { root } = makeFixture();
  const absentDir = path.join(root, "absent-data");
  vi.stubEnv("TALKING_STICK_DATA_DIR", absentDir);
  const output = captureStdout();

  await runCli(["portal", "--themes", "--json"]);
  const listed = JSON.parse(output());
  expect(listed.themes.map((t: { name: string }) => t.name)).toContain("basic");
  expect(fs.existsSync(absentDir)).toBe(false);

  const beforePrint = output().length;
  await runCli(["portal", "--theme", "basic", "--print", "--text"]);
  const summary = output().slice(beforePrint);
  expect(summary).toContain("Theme: basic (Basic)");
  expect(summary).toContain("API: v1");
  expect(summary).toContain("Data: needs, rooms, keepers, sets, shared_goals, workers, messages");
  expect(fs.existsSync(absentDir)).toBe(false);

  const beforePrintJson = output().length;
  await runCli(["portal", "--theme", "basic", "--print", "--json"]);
  const printedJson = JSON.parse(output().slice(beforePrintJson));
  expect(printedJson.theme).toMatchObject({ name: "basic", title: "Basic", api: 1 });
  expect(fs.existsSync(absentDir)).toBe(false);

  // With no theme chosen or remembered the default is orrery; a remembered theme still wins.
  expect(listed.themes.map((t: { name: string }) => t.name)).toContain("orrery");
  const beforeDefault = output().length;
  await runCli(["portal", "--print", "--text"]);
  const defaultSummary = output().slice(beforeDefault);
  expect(defaultSummary).toContain("Theme: orrery (Orrery)");
  expect(defaultSummary).not.toContain("Switchable in page");
  const beforeDefaultJson = output().length;
  await runCli(["portal", "--theme", "orrery", "--print", "--json"]);
  const defaultJson = JSON.parse(output().slice(beforeDefaultJson));
  expect(defaultJson.theme).toMatchObject({ name: "orrery" });
  expect(defaultJson.switchable).toBeUndefined();
  expect(printedJson.switchable).toBeUndefined();
  const rememberedDir = path.join(root, "remembered-data");
  fs.mkdirSync(rememberedDir, { recursive: true });
  fs.writeFileSync(path.join(rememberedDir, "portal-state.json"), JSON.stringify({ theme: "basic" }));
  vi.stubEnv("TALKING_STICK_DATA_DIR", rememberedDir);
  const beforeRemembered = output().length;
  await runCli(["portal", "--print", "--text"]);
  expect(output().slice(beforeRemembered)).toContain("Theme: basic (Basic)");
  fs.writeFileSync(path.join(rememberedDir, "portal-state.json"), JSON.stringify({ theme: "lens" }));
  const beforeShelved = output().length;
  await runCli(["portal", "--print", "--text"]);
  expect(output().slice(beforeShelved)).toContain("Theme: orrery (Orrery)");
  const beforeExplicitLens = output().length;
  await runCli(["portal", "--theme", "lens", "--print", "--text"]);
  expect(output().slice(beforeExplicitLens)).toContain("Theme: lens (Lens)");
  vi.stubEnv("TALKING_STICK_DATA_DIR", absentDir);
  expect(fs.existsSync(absentDir)).toBe(false);

  // Rejects unknown or traversal theme names
  await expect(runCli(["portal", "--theme", "nonexistent", "--print"])).rejects.toThrow(/Unknown built-in theme/);
  await expect(runCli(["portal", "--theme", "../escape", "--print"])).rejects.toThrow(/Unknown built-in theme/);

  // Refuses to start inside an agent session (Claude and Antigravity env markers)
  vi.stubEnv("CLAUDECODE", "1");
  await expect(runCli(["portal", "--no-open"])).rejects.toThrow(/operator shell, not inside an agent session/);

  vi.stubEnv("CLAUDECODE", "");
  vi.stubEnv("ANTIGRAVITY_AGENT", "1");
  await expect(runCli(["portal", "--no-open"])).rejects.toThrow(/operator shell, not inside an agent session/);
});

test("built-in basic theme serves all static assets with strict CSP and no external URLs", async () => {
  const { dataDir } = makeFixture();
  const portal = await startServer(dataDir);

  for (const [assetPath, expectedType] of [
    ["/", "text/html; charset=utf-8"],
    ["/style.css", "text/css; charset=utf-8"],
    ["/app.js", "text/javascript; charset=utf-8"],
    ["/portal.js", "text/javascript; charset=utf-8"]
  ] as const) {
    const res = await rawRequest(portal.port, {
      path: assetPath,
      headers: { Host: portal.host }
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe(expectedType);
    expect(res.body).not.toMatch(/https?:\/\//i);
  }
});

test("basic theme merges in-flight room messages by seq without dropping live SSE messages", async () => {
  interface MockEl {
    tag: string;
    className: string;
    type: string;
    children: MockEl[];
    listeners: Record<string, Array<() => void>>;
    _text: string;
    textContent: string;
    appendChild(child: MockEl): MockEl;
    addEventListener(name: string, fn: () => void): void;
  }

  const makeEl = (tag: string): MockEl => {
    const el: MockEl = {
      tag,
      className: "",
      type: "",
      children: [],
      listeners: {},
      _text: "",
      get textContent() {
        return el.children.length > 0 ? el.children.map(c => c.textContent).join(" ") : el._text;
      },
      set textContent(value: string) {
        el._text = value;
        if (value === "") el.children.length = 0;
      },
      appendChild(child: MockEl) {
        el.children.push(child);
        return child;
      },
      addEventListener(name: string, fn: () => void) {
        el.listeners[name] ??= [];
        el.listeners[name]!.push(fn);
      }
    };
    return el;
  };

  const elements = new Map<string, MockEl>();
  for (const id of ["status", "counts", "needs-list", "rooms-list", "messages-room", "messages-list", "keepers-list", "workers-list"]) {
    elements.set(id, makeEl("div"));
  }

  let resolveMessagesGet: ((value: unknown) => void) | null = null;
  let pushSseChunk: ((chunk: string | null) => void) | null = null;
  const sseQueue: Array<string | null> = [];
  const sseWaiters: Array<(chunk: string | null) => void> = [];

  pushSseChunk = chunk => {
    const waiter = sseWaiters.shift();
    if (waiter) waiter(chunk);
    else sseQueue.push(chunk);
  };

  const nextSseChunk = () => new Promise<string | null>(resolve => {
    if (sseQueue.length > 0) resolve(sseQueue.shift()!);
    else sseWaiters.push(resolve);
  });

  const encoder = new TextEncoder();
  const mockFetch = (url: string) => {
    if (url === "/api/v1/snapshot") {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          api: 1,
          launch: "launch-1",
          rev: 0,
          needs: [],
          rooms: [{ id: "room-1", name: "alpha", state: "open", keeper: null, agents: [] }],
          keepers: [],
          workers: []
        })
      });
    }
    if (url.startsWith("/api/v1/events")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => {
              const chunk = await nextSseChunk();
              return chunk === null ? { done: true, value: undefined } : { done: false, value: encoder.encode(chunk) };
            }
          })
        }
      });
    }
    if (url.startsWith("/api/v1/rooms/room-1/messages")) {
      return new Promise(resolve => {
        resolveMessagesGet = (payload: unknown) => resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(payload)
        });
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const appSource = fs.readFileSync(path.resolve("themes/basic/app.js"), "utf8");
  const sandbox = {
    document: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => makeEl(tag)
    },
    sessionStorage: {
      getItem: (key: string) => key === "rooms.portal.token" ? "test-token" : null
    },
    fetch: mockFetch,
    URLSearchParams,
    TextDecoder,
    setTimeout: () => 0,
    encodeURIComponent
  };
  // The theme loads the shared client first, as its page does.
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), context);
  vm.runInContext(appSource, context);

  // Wait for snapshot render so the room button exists
  await sleep(20);
  const roomsList = elements.get("rooms-list")!;
  expect(roomsList.children).toHaveLength(1);
  const roomButton = roomsList.children[0]!.children[0]!;
  expect(roomButton.listeners.click).toHaveLength(1);

  // Click room -> starts GET /messages (held open in flight)
  roomButton.listeners.click[0]!();
  await sleep(10);
  expect(resolveMessagesGet).not.toBeNull();

  // Live SSE message seq 3 arrives BEFORE the GET /messages response settles
  const liveEnvelope = {
    api: 1,
    launch: "launch-1",
    rev: 1,
    kind: "message",
    payload: {
      room_id: "room-1",
      message: { seq: 3, room_id: "room-1", from: "claude:a", to: null, recipients: null, at: AT, body: "live during fetch" }
    }
  };
  pushSseChunk!(`id: 1\nevent: message\ndata: ${JSON.stringify(liveEnvelope)}\n\n`);
  await sleep(20);

  // Now the older GET /messages page [seq 1, seq 2] arrives
  resolveMessagesGet!({
    api: 1,
    room_id: "room-1",
    messages: [
      { seq: 1, room_id: "room-1", from: "claude:a", to: null, recipients: null, at: AT, body: "older-1" },
      { seq: 2, room_id: "room-1", from: "claude:a", to: null, recipients: null, at: AT, body: "older-2" }
    ],
    has_more: false,
    next_before: null
  });
  await sleep(20);

  // All 3 messages must remain rendered in seq order
  const rendered = elements.get("messages-list")!.children.map(li => li.textContent);
  expect(rendered).toEqual([
    "#1 claude older-1",
    "#2 claude older-2",
    "#3 claude live during fetch"
  ]);
  pushSseChunk!(null);
});

test.skipIf(process.platform === "win32")("invites an exact room seat through the headless path, with no service setup", async () => {
  const { dataDir, service, root, homeDir, makeRoomDir } = makeFixture();
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
  const skill = path.join(homeDir, ".gemini", "config", "skills", "rooms");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "# Scratch skill\n");
  const a = service.openRoom({ context_path: makeRoomDir("alpha") });
  const b = service.openRoom({ context_path: makeRoomDir("beta") });
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  const post = (request_id: string, args: Record<string, unknown>, confirmed = false) => rawRequest(portal.port, {
    method: "POST", path: "/api/v1/actions/room.invite",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id, args, ...(confirmed ? { confirmed: true } : {}) })
  });
  const args = { room_id: a.room_id, harness: "antigravity" };
  expect(JSON.parse((await post("offline", args)).body)).toMatchObject({ ok: false, code: "server_not_running" });
  const paths = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(paths.database);
  cleanups.push(() => store.close());
  const lock = JSON.stringify({ pid: process.pid, process_started_at: getCurrentProcessStartedAt() });
  fs.writeFileSync(paths.lock, lock);
  const choices = async (roomId: string) => {
    const reply = await rawRequest(portal.port, { path: "/api/v1/snapshot",
      headers: { Host: portal.host, "X-Portal-Token": portal.token } });
    return JSON.parse(reply.body).rooms.find((room: { id: string }) => room.id === roomId).menu[0].choices;
  };
  expect(await choices(a.room_id)).toContainEqual(expect.objectContaining({
    args, label: "agy", enabled: true, reason: null
  }));
  expect((await post("bad-mode", { ...args, restricted: "false" })).status).toBe(400);
  expect((await post("bad-shape", { ...args, cwd: "/other" })).status).toBe(400);
  expect((await post("bad-harness", { ...args, harness: "shell" })).status).toBe(400);
  expect((await post("missing", { ...args, room_id: "not-a-room" })).status).toBe(404);
  const firstTry = await post("unconfirmed", args);
  expect(firstTry.status).toBe(409);
  expect(JSON.parse(firstTry.body)).toMatchObject({ code: "headless_access_confirmation_required" });
  expect(store.workers()).toEqual([]);
  const second = await post("restricted", { ...args, room_id: b.room_id, restricted: true });
  expect(second.status, second.body).toBe(200);
  expect(JSON.parse((await post("still-unconfirmed", args)).body)).toMatchObject({ code: "headless_access_confirmation_required" });
  const [first, repeat] = await Promise.all([post("one", args, true), post("one", args, true)]);
  expect(first.status, first.body).toBe(200);
  expect(repeat.body).toBe(first.body);
  const duplicate = await post("different", args);
  expect(JSON.parse(duplicate.body)).toMatchObject({ ok: false, code: "seat_occupied" });
  const started = JSON.parse(first.body).result;
  expect(started).toMatchObject({ room_id: a.room_id, restricted: false, worker_action: "added" });
  expect(JSON.parse(store.worker(started.worker_id)!.spec_json)).toMatchObject({
    cwd: a.canonical_path, permissions: { harness: "antigravity", mode: "bypassPermissions" }
  });
  expect(await choices(a.room_id)).toContainEqual(expect.objectContaining({ args, enabled: false, reason: "Seat occupied" }));
  expect(JSON.parse(store.worker(JSON.parse(second.body).result.worker_id)!.spec_json)).toMatchObject({
    cwd: b.canonical_path, permissions: { harness: "antigravity", mode: "default" }
  });
  expect(service.getRecentRoomEvents({ room_id: a.room_id, event_types: ["invite"], limit: 10 })).toHaveLength(1);
  expect(fs.readFileSync(paths.lock, "utf8")).toBe(lock);
  expect(fs.existsSync(path.join(homeDir, "Library", "LaunchAgents"))).toBe(false);
});

test("keeper.open checks the name like the command, opens nothing itself and returns the line to paste", async () => {
  const { service, dataDir, homeDir, makeRoomDir } = makeFixture();
  service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:a" });
  const registrar = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  try {
    registrar.registerKeeper({ alias: "taken", agent_id: "codex:taken", endpoint: {
      transport: "codex_queue", address: "taken", secret: null, harness_session_id: "harness:taken", host_id: HOST,
      pid: 4242, process_started_at: "exact start" } });
  } finally { registrar.close(); }
  const basic = resolveBuiltinThemeByName("basic");
  const portal = await startServer(dataDir, { theme: {
    ...basic, manifest: { ...basic.manifest, uses: { ...basic.manifest.uses, actions: ["keeper.open"] } }
  } });
  let request = 0;
  const open = async (args: unknown) => {
    const response = await rawRequest(portal.port, { method: "POST", path: "/api/v1/actions/keeper.open",
      headers: { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": "application/json", Origin: portal.url },
      body: JSON.stringify({ request_id: `open-${request++}`, args }) });
    return { status: response.status, body: JSON.parse(response.body) };
  };
  const line = "Use the rooms-keeper skill. Run: rooms keeper register night-keeper";

  // The suite switches the launcher off, so the answer is the fallback.
  expect(await open({ alias: "Night-Keeper", harness: "claude" })).toEqual({ status: 200, body: { ok: true, result: {
    alias: "night-keeper", harness: "claude", app: "Claude", line, opened: false, reason: "disabled by TT_DISABLE_KEEPER_OPEN" } } });

  vi.stubEnv("TT_DISABLE_KEEPER_OPEN", "");
  vi.stubEnv("TT_KEEPER_OPEN_REHEARSAL", "1");
  expect((await open({ alias: "night-keeper", harness: "codex" })).body).toEqual({ ok: true, result: {
    alias: "night-keeper", harness: "codex", app: "Codex", line, opened: true } });
  // A rehearsal launches nothing and creates nothing, and nothing registers until the session does.
  expect(fs.existsSync(path.join(homeDir, ".local", "share", "rooms-keepers"))).toBe(false);
  expect(service.listKeepers().map(keeper => keeper.alias)).toEqual(["taken"]);

  // Antigravity Desktop returns pasteable instructions without launching a URL or creating a folder.
  expect(await open({ alias: "night-keeper", harness: "agy" })).toEqual({ status: 200, body: { ok: true, result: {
    alias: "night-keeper", harness: "antigravity", app: "Antigravity Desktop", line, opened: false,
    reason: "Antigravity Desktop opens dedicated keeper chats manually" } } });
  expect(fs.existsSync(path.join(homeDir, ".local", "share", "rooms-keepers"))).toBe(false);

  expect(await open({ alias: "taken", harness: "claude" })).toMatchObject({ status: 409, body: { ok: false, code: "keeper_alias_in_use" } });
  for (const args of [{ alias: "a&q=x", harness: "claude" }, { alias: "lead", harness: "opencode" }, { alias: "lead", harness: "grok" },
    { alias: "lead" }, { alias: "lead", harness: "claude", folder: "/tmp/x" }, { alias: "lead", harness: "claude", url: "x://y" }]) {
    expect(await open(args), JSON.stringify(args)).toMatchObject({ status: 400, body: { ok: false, code: "invalid_input" } });
  }
});

test.skipIf(process.platform !== "darwin")("G26 scratch Codex keeper: portal start, chat, same-thread server restart, chat and stop", async () => {
  const { dataDir } = makeFixture();
  const service = new TalkingStickService({ dataDir });
  const paths = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(paths.database);
  cleanups.push(() => { service.close(); store.close(); });
  fs.writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, process_started_at: getCurrentProcessStartedAt() }));
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  const headers = { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": "application/json", Origin: portal.url };
  let request = 0;
  const post = async (action: string, args: object) => {
    const response = await rawRequest(portal.port, { method: "POST", path: `/api/v1/actions/keeper.${action}`, headers,
      body: JSON.stringify({ request_id: `scratch-${request++}`, args: { alias: "atlas", ...args }, confirmed: true }) });
    const body = JSON.parse(response.body);
    expect(body).toMatchObject({ ok: true });
    return body.result;
  };
  const history = async () => JSON.parse((await rawRequest(portal.port, { headers, path: "/api/v1/keepers/atlas/messages" })).body);
  expect(await post("start", { harness: "codex" })).toMatchObject({ status: "sign_in_needed" });
  const cwd = JSON.parse(store.worker("keeper-atlas")!.spec_json).cwd;
  const unexpected = path.join(cwd, "unexpected");
  fs.writeFileSync(unexpected, "");
  const refused = await rawRequest(portal.port, { method: "POST", path: "/api/v1/actions/keeper.start", headers,
    body: JSON.stringify({ request_id: "tampered-profile", args: { alias: "atlas", harness: "codex", full: false }, confirmed: true }) });
  expect(refused.status).toBe(400);
  expect(JSON.parse(refused.body)).toMatchObject({ ok: false, code: "invalid_input", message: expect.stringContaining("intact private profile") });
  expect(refused.body).not.toContain(cwd);
  expect(store.worker("keeper-atlas")?.hold_reason).toBe("auth_required");
  fs.unlinkSync(unexpected);
  // A synthetic provider, no sign-in. A real disposable child gives the portal independent process evidence.
  const adapter = new FakeAdapter("codex");
  adapter.start = async (spec, generation, spawned) => {
    const child = spawn("/bin/sleep", ["90"], { stdio: "ignore" });
    const exited = once(child, "exit");
    const stop = async () => { if (child.exitCode === null && !child.signalCode) child.kill(); await exited; };
    cleanups.push(stop);
    const pid = child.pid!;
    const started = createSystemProcessInspector().inspect(pid)!.startTime!;
    spawned({ pid, pgid: pid, processStartedAt: started });
    const handle = new FakeHandle(spec, generation, pid);
    Object.assign(handle, { processStartedAt: started });
    handle.emit({ type: "session", session_id: spec.resume_session_id ?? "scratch-thread" });
    adapter.handles.push(handle);
    const end = handle.stop.bind(handle);
    handle.stop = async () => { await stop(); await end(); };
    return Object.assign(handle, { askKeeper: async (q: KeeperQuestion) =>
      q.current() && q.bind("turn-" + q.requestId) ? "Reply " + q.text : null });
  };
  const make = () => new Server({ store, adapters: { codex: adapter }, bootstrap: true, dataDir,
    ownsKeeperServer: () => true, bridge: createRoomBridge(service, { dataDir }), processLiveness: () => "gone" });
  const worker = "keeper-atlas";
  expect(store.releaseHold(worker, "auth_required", AT)).toBe(true);
  let inbox = "";
  for (const body of ["before", "after"]) {
    const daemon = make();
    daemon.reconcileStartup();
    await daemon.tick();
    await daemon.tick();
    expect(store.worker(worker)?.hold_reason).toBeNull();
    expect(adapter.last.spec.resume_session_id).toBe(inbox ? "scratch-thread" : undefined);
    const current = service.readKeeperConversation("atlas", 10).inbox;
    expect(current).toBeTruthy();
    if (inbox) expect(current).toBe(inbox);
    inbox = current!;
    expect(await post("message", { body, inbox })).toMatchObject({ delivery_status: "queued" });
    await daemon.tick();
    await daemon.tick();
    expect((await history()).messages.map((m: { body: string }) => m.body)).toEqual(body === "before"
      ? ["before", "Reply before"] : ["before", "Reply before", "after", "Reply after"]);
    expect(adapter.last.submitted).toEqual([]);
    expect(adapter.last.answers).toEqual([]);
    expect(adapter.last.remoteCalls).toEqual([]);
    if (body === "after") {
      await post("stop", {});
      await daemon.tick();
      await daemon.tick();
      expect(service.listKeepers()).toEqual([]);
    }
    await daemon.shutdown();
  }
  expect(adapter.handles).toHaveLength(2);
});

test("keeper.start, keeper.restart and keeper.stop run a keeper on the rooms server and the snapshot shows it", async () => {
  const { service, dataDir, homeDir, makeRoomDir } = makeFixture();
  service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:a" });
  const basic = resolveBuiltinThemeByName("basic");
  const portal = await startServer(dataDir, { theme: { ...basic, manifest: { ...basic.manifest, uses: {
    data: [...basic.manifest.uses.data, "keepers"], actions: ["keeper.open", "keeper.start", "keeper.restart", "keeper.stop", "keeper.remove"] } } } });
  let request = 0;
  const post = async (name: string, args: unknown, confirmed = false) => {
    const response = await rawRequest(portal.port, { method: "POST", path: `/api/v1/actions/${name}`,
      headers: { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": "application/json", Origin: portal.url },
      body: JSON.stringify({ request_id: `keeper-${request++}`, args, ...(confirmed ? { confirmed: true } : {}) }) });
    return { status: response.status, body: JSON.parse(response.body) };
  };
  const snapshot = async () => JSON.parse((await rawRequest(portal.port, { method: "GET", path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token } })).body);

  // With no server running there is nothing to keep a keeper alive; the answer names the desktop route.
  const refused = await post("keeper.start", { alias: "night-keeper" });
  expect(refused.body).toMatchObject({ ok: false, code: "server_not_running" });
  expect(refused.body.message).toContain("rooms keeper open <name>");
  expect((await snapshot()).keeper_menu[0]).toMatchObject({ action: "keeper.start",
    choices: ["claude", "codex"].map(harness => ({ args: { harness }, enabled: false, reason: "The rooms server is not running" })) });

  const paths = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(paths.database);
  cleanups.push(() => store.close());
  fs.writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, process_started_at: getCurrentProcessStartedAt() }));
  const bin = path.join(homeDir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  vi.stubEnv("PATH", [bin, "/usr/bin", "/bin"].join(path.delimiter));

  for (const args of [
    { alias: "a b" }, { alias: "lead", full: "yes" }, { alias: "lead", harness: "codex", full: true }, {},
    { alias: "lead", model: "" }, { alias: "lead", model: "gpt 5" }, { alias: "lead", model: "--bad" }, { alias: "lead", model: 123 }
  ]) {
    expect(await post("keeper.start", args), JSON.stringify(args)).toMatchObject({ status: 400, body: { ok: false, code: "invalid_input" } });
  }
  expect(store.workers()).toEqual([]);
  // keeper.open never accepts a model argument.
  expect(await post("keeper.open", { alias: "desktop-k", harness: "claude", model: "claude-opus-4-6" }))
    .toMatchObject({ status: 400, body: { ok: false, code: "invalid_input" } });

  expect(await post("keeper.start", { alias: "Night-Keeper" })).toEqual({ status: 200, body: { ok: true, result: {
    alias: "night-keeper", harness: "claude", status: "started", restricted: true } } });
  expect(await post("keeper.start", { alias: "Model-Keeper", model: "claude-opus-4-6" })).toEqual({ status: 200, body: { ok: true, result: {
    alias: "model-keeper", harness: "claude", status: "started", restricted: true, configured_model: "claude-opus-4-6" } } });
  expect(JSON.parse(store.worker("keeper-model-keeper")!.spec_json).model).toBe("claude-opus-4-6");
  // Mismatched model on existing keeper is refused; omission preserves it.
  expect(await post("keeper.start", { alias: "model-keeper", model: "claude-sonnet-4-6" }))
    .toMatchObject({ status: 400, body: { ok: false, code: "invalid_input" } });
  expect(await post("keeper.start", { alias: "model-keeper" })).toEqual({ status: 200, body: { ok: true, result: {
    alias: "model-keeper", harness: "claude", status: "running", restricted: true, configured_model: "claude-opus-4-6" } } });
  store.removeWorker("keeper-model-keeper");
  expect(JSON.parse(store.worker("keeper-night-keeper")!.spec_json)).toMatchObject({
    cwd: path.join(homeDir, ".local", "share", "rooms-keepers"), permissions: { harness: "claude", mode: "default" },
    keeper: { alias: "night-keeper", remote_control: true } });
  expect((await post("keeper.start", { alias: "full-keeper", full: true })).body.result).toMatchObject({ status: "started", restricted: false });
  store.removeWorker("keeper-full-keeper");

  // Not registered yet: listed apart from the registered keepers, with its own actions.
  const starting = await snapshot();
  expect(starting.keepers).toEqual([]);
  expect(starting.keeper_menu[0].choices[0]).toMatchObject({ enabled: true, reason: null });
  expect(starting.starting_keepers).toEqual([{ alias: "night-keeper", harness: "claude",
    server: { state: "starting", hold_reason: null, restricted: true, remote_desired: true, remote_supported: true, remote: "pending", remote_url: null },
    menu: [
      { action: "keeper.restart", args: { alias: "night-keeper" }, label: "Restart", enabled: true, reason: null, effect: "Restart night-keeper in the same session" },
      { action: "keeper.stop", args: { alias: "night-keeper" }, label: "Remove keeper", enabled: true, reason: null, effect: "Stop and remove night-keeper",
        note: "Its session ends. It stays in Claude’s session list until you archive it there." }
    ] }]);

  // Registered: the keeper itself carries the server line, the link and the same actions.
  const registrar = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  try {
    registrar.registerKeeper({ alias: "night-keeper", agent_id: "claude:night", endpoint: {
      transport: "codex_queue", address: "night", secret: null, harness_session_id: "harness:night", host_id: HOST,
      pid: 4242, process_started_at: "exact start" } });
  } finally { registrar.close(); }
  store.db.prepare(`INSERT INTO generations (worker_id, generation, state, started_at) VALUES ('keeper-night-keeper', 1, 'idle', ?)`).run(AT);
  store.recordKeeperRemote("keeper-night-keeper", "night-keeper", 1, AT,
    { remote_session_id: "entry_1", remote_url: "https://remote.example/code/entry_1" });
  const registered = await snapshot();
  expect(registered.starting_keepers).toEqual([]);
  expect(registered.keepers).toMatchObject([{ alias: "night-keeper",
    server: { state: "idle", restricted: true, remote_desired: true, remote_supported: true, remote: "on", remote_url: "https://remote.example/code/entry_1" },
    menu: [{ action: "keeper.rename", label: "Rename", input: "new_alias", enabled: true },
      { action: "keeper.remote_control", label: "Turn remote control off" },
      { action: "keeper.restart", label: "Restart" }, { action: "keeper.stop", label: "Remove keeper" }] }]);

  // Restart and Stop ask first; a stopping keeper offers neither again.
  expect((await post("keeper.stop", { alias: "night-keeper" })).body).toMatchObject({ ok: false, code: "confirmation_required" });
  expect((await post("keeper.restart", { alias: "night-keeper" }, true)).body).toEqual({ ok: true, result: { alias: "night-keeper", desired: "running" } });
  expect(store.worker("keeper-night-keeper")?.restart_next).toBeTruthy();
  expect((await post("keeper.stop", { alias: "night-keeper" }, true)).body).toEqual({ ok: true, result: { alias: "night-keeper", desired: "stopped" } });
  expect((await snapshot()).keepers[0].menu).toMatchObject([
    { action: "keeper.rename", enabled: false, reason: "Stopping" },
    { action: "keeper.remote_control", enabled: false, reason: "Stopping" },
    { action: "keeper.restart", enabled: false, reason: "Stopping" }, { action: "keeper.stop", enabled: false, reason: "Stopping" }]);
  expect((await post("keeper.restart", { alias: "night-keeper" }, true)).body).toMatchObject({ ok: false, code: "target_active" });
  expect((await post("keeper.stop", { alias: "desk" }, true)).body).toMatchObject({ ok: false, code: "unknown_target" });
});

test("keeper.remote_control requires confirmation, fences alias/inbox/worker/generation/session/version, and rejects non-operator or replaced targets", async () => {
  const { dataDir, root } = makeFixture();
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter),
    TALKING_STICK_DATA_DIR: dataDir, TT_SERVER_STATE_DIR: path.join(root, "state") };
  const restoreEnv = Object.fromEntries(["HOME", "PATH", "TALKING_STICK_DATA_DIR", "TT_SERVER_STATE_DIR"].map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  cleanups.push(() => {
    for (const [k, v] of Object.entries(restoreEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
  const store = new ServerStore(paths.database);
  cleanups.push(() => store.close());
  fs.writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, process_started_at: getCurrentProcessStartedAt() }));
  const AT = "2026-11-02T10:00:00.000Z";
  store.addWorker({
    worker_id: "keeper-alpha", harness: "claude", cwd: home,
    permissions: { harness: "claude", mode: "default" }, env: [],
    keeper: { alias: "alpha", remote_control: true }
  }, "human:op", AT);
  store.recordGeneration({
    worker_id: "keeper-alpha", generation: 1, state: "idle", started_at: AT,
    pid: 4242, pgid: 4242, process_started_at: "start-1", session_id: "sess-1", delivery_token_hash: null
  });
  store.recordKeeperRemote("keeper-alpha", "alpha", 1, AT, {
    state: "on", remote_session_id: "rem-secret-1", remote_url: "https://remote.example/code/rem-secret-1", version: 1
  });
  const svc = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => svc.close());
  svc.registerKeeper({ alias: "alpha", agent_id: "claude:alpha", endpoint: {
    transport: "claude_inbox", address: "alpha", secret: "secret-1", harness_session_id: "harness:sess-1",
    host_id: HOST, pid: 4242, process_started_at: "start-1"
  } });
  const inbox = svc.listKeepers({ conversationTokens: true }).find(k => k.alias === "alpha")!.conversation_inbox!;
  const declared = new Set(["keeper.remote_control"]);
  const operatorActions = new PortalActions(dataDir, declared, Date.now, undefined, undefined, { agent_id: "human:op", process_metadata: {} });
  const agentActions = new PortalActions(dataDir, declared, Date.now, undefined, undefined, { agent_id: "claude:other", process_metadata: {} });
  cleanups.push(() => operatorActions.close());
  cleanups.push(() => agentActions.close());

  const args = {
    alias: "alpha", mode: "off", worker_id: "keeper-alpha", generation: 1,
    session_id: "sess-1", expected_version: 1, inbox
  };
  // Confirmation required.
  expect(await operatorActions.run("keeper.remote_control", { request_id: "rc-1", args }))
    .toMatchObject({ status: 409, body: { ok: false, code: "confirmation_required" } });
  // Non-operator refused with 403.
  expect(await agentActions.run("keeper.remote_control", { request_id: "rc-2", confirmed: true, args }))
    .toMatchObject({ status: 403, body: { ok: false, code: "operator_only" } });
  // Stale inbox token refused with 409 keeper_changed.
  expect(await operatorActions.run("keeper.remote_control", {
    request_id: "rc-3", confirmed: true, args: { ...args, inbox: "wrong-inbox-token" }
  })).toMatchObject({ status: 409, body: { ok: false, code: "keeper_changed" } });
  // Valid confirmed toggle succeeds with URL-free sanitized response and pending status.
  const ok = await operatorActions.run("keeper.remote_control", { request_id: "rc-4", confirmed: true, args });
  expect(ok).toMatchObject({
    status: 200,
    body: { ok: true, result: { alias: "alpha", worker_id: "keeper-alpha", generation: 1, desired_version: 2, remote_desired: false, remote: "pending" } }
  });
  expect(JSON.stringify(ok)).not.toContain("https://remote.example");
  expect(JSON.stringify(ok)).not.toContain("rem-secret-1");
  // Stale version fails on retry with fresh request_id.
  const stale = await operatorActions.run("keeper.remote_control", { request_id: "rc-5", confirmed: true, args });
  expect(stale).toMatchObject({ status: 409, body: { ok: false, code: "target_active" } });
  expect(JSON.stringify(stale)).not.toContain("https://remote.example");
});

test("keeper.assign can require a room that still has no keeper and the registration that was shown", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const room = service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:a" });
  const registrar = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  const register = (alias: string, session = alias) => registrar.registerKeeper({ alias, agent_id: `codex:${session}`, endpoint: {
    transport: "codex_queue", address: session, secret: null, harness_session_id: `harness:${session}`, host_id: HOST,
    pid: 4242, process_started_at: "exact start" } });
  cleanups.push(() => registrar.close());
  register("first");
  register("second");
  const inbox = (alias: string) => registrar.listKeepers({ conversationTokens: true }).find(keeper => keeper.alias === alias)!.conversation_inbox!;
  const basic = resolveBuiltinThemeByName("basic");
  const portal = await startServer(dataDir, { theme: {
    ...basic, manifest: { ...basic.manifest, uses: { ...basic.manifest.uses, actions: ["keeper.assign"] } }
  } });
  let request = 0;
  const assign = async (args: unknown) => {
    const response = await rawRequest(portal.port, { method: "POST", path: "/api/v1/actions/keeper.assign",
      headers: { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": "application/json", Origin: portal.url },
      body: JSON.stringify({ request_id: `assign-${request++}`, args }) });
    return { status: response.status, body: JSON.parse(response.body) };
  };
  const keeper = () => registrar.getRoomKeeper(room.room_id)?.alias ?? null;
  const shown = inbox("second");

  // The room gained a keeper after the offer was drawn: the quick assignment leaves it alone.
  expect((await assign({ room_id: room.room_id, alias: "first" })).status).toBe(200);
  expect(await assign({ room_id: room.room_id, alias: "second", if_unassigned: true, inbox: shown }))
    .toMatchObject({ status: 409, body: { ok: false, code: "keeper_changed", message: expect.stringContaining("now kept by first") } });
  expect(keeper()).toBe("first");
  // An explicit reassignment still replaces it, and repeating the keeper a room already has is not a conflict.
  expect((await assign({ room_id: room.room_id, alias: "second" })).status).toBe(200);
  expect((await assign({ room_id: room.room_id, alias: "second", if_unassigned: true, inbox: shown })).status).toBe(200);
  expect((await assign({ room_id: room.room_id, alias: null })).status).toBe(200);

  // The name now belongs to a different session: the registration that was shown is gone.
  registrar.unregisterKeeper({ alias: "second", agent_id: "human:operator" });
  register("second", "replacement");
  expect(inbox("second")).not.toBe(shown);
  expect(await assign({ room_id: room.room_id, alias: "second", if_unassigned: true, inbox: shown }))
    .toMatchObject({ status: 409, body: { ok: false, code: "keeper_changed" } });
  expect(keeper()).toBeNull();
  expect((await assign({ room_id: room.room_id, alias: "second", if_unassigned: true, inbox: inbox("second") })).status).toBe(200);
  expect(keeper()).toBe("second");

  for (const args of [{ room_id: room.room_id, alias: "second", if_unassigned: false }, { room_id: room.room_id, alias: null, if_unassigned: true },
    { room_id: room.room_id, alias: null, inbox: shown }, { room_id: room.room_id, alias: "second", inbox: "" }]) {
    expect(await assign(args), JSON.stringify(args)).toMatchObject({ status: 400, body: { ok: false, code: "invalid_input" } });
  }
});

test("keeper.remove unregisters the keeper that was shown, frees its rooms and leaves a server-run keeper to keeper.stop", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const room = service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:a" });
  const registrar = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  const register = (alias: string, session = alias) => registrar.registerKeeper({ alias, agent_id: `codex:${session}`, endpoint: {
    transport: "codex_queue", address: session, secret: null, harness_session_id: `harness:${session}`, host_id: HOST,
    pid: 4242, process_started_at: "exact start" } });
  cleanups.push(() => registrar.close());
  register("desk");
  registrar.setRoomKeeper({ room_id: room.room_id, alias: "desk", agent_id: "human:try-lead" });
  const basic = resolveBuiltinThemeByName("basic");
  const portal = await startServer(dataDir, { theme: { ...basic, manifest: { ...basic.manifest, uses: {
    data: [...basic.manifest.uses.data, "keepers"], actions: ["keeper.remove"] } } } });
  let request = 0;
  const remove = async (args: unknown, confirmed = true) => {
    const response = await rawRequest(portal.port, { method: "POST", path: "/api/v1/actions/keeper.remove",
      headers: { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": "application/json", Origin: portal.url },
      body: JSON.stringify({ request_id: `remove-${request++}`, args, ...(confirmed ? { confirmed: true } : {}) }) });
    return { status: response.status, body: JSON.parse(response.body) };
  };
  const snapshot = async () => JSON.parse((await rawRequest(portal.port, { path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token } })).body);

  // The keeper's own menu offers it, in the words the confirmation shows. The portal cannot reach this fixture's session.
  const shown = (await snapshot()).keepers[0];
  expect(shown.reachable).toBe(false);
  expect(shown.menu.at(-1)).toEqual({ action: "keeper.remove", args: { alias: "desk", inbox: shown.inbox }, label: "Remove keeper",
    enabled: true, reason: null, effect: "Remove desk", note: "alpha moves to No keeper. Its session cannot be reached, so only its registration is removed." });

  // It asks first, and a name that now belongs to another session is left alone.
  expect((await remove({ alias: "desk", inbox: shown.inbox }, false)).body).toMatchObject({ ok: false, code: "confirmation_required" });
  registrar.unregisterKeeper({ alias: "desk", agent_id: "human:try-lead" });
  register("desk", "another");
  registrar.setRoomKeeper({ room_id: room.room_id, alias: "desk", agent_id: "human:try-lead" });
  expect((await remove({ alias: "desk", inbox: shown.inbox })).body).toMatchObject({ ok: false, code: "keeper_changed" });
  expect(registrar.getRoomKeeper(room.room_id)?.alias).toBe("desk");

  // The registration that is shown goes, and its room has no keeper.
  const current = (await snapshot()).keepers[0];
  expect((await remove({ alias: "desk", inbox: current.inbox })).body).toEqual({ ok: true, result: { alias: "desk", removed: true } });
  expect(registrar.listKeepers()).toEqual([]);
  expect(registrar.getRoomKeeper(room.room_id)).toBeNull();
  expect((await snapshot()).keepers).toEqual([]);
  expect((await remove({ alias: "desk" })).body).toMatchObject({ ok: false, code: "keeper_not_found" });
});

test("keeper.rename renames the keeper that was shown in one step and its rooms keep it", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const room = service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:a" });
  const registrar = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  const register = (alias: string, session = alias) => registrar.registerKeeper({ alias, agent_id: `codex:${session}`, endpoint: {
    transport: "codex_queue", address: session, secret: null, harness_session_id: `harness:${session}`, host_id: HOST,
    pid: 4242, process_started_at: "exact start" } });
  cleanups.push(() => registrar.close());
  register("desk");
  register("other");
  registrar.setRoomKeeper({ room_id: room.room_id, alias: "desk", agent_id: "human:try-lead" });
  const basic = resolveBuiltinThemeByName("basic");
  const portal = await startServer(dataDir, { theme: { ...basic, manifest: { ...basic.manifest, uses: {
    data: [...basic.manifest.uses.data, "keepers"], actions: ["keeper.rename", "keeper.remove"] } } } });
  let request = 0;
  const rename = async (args: unknown) => {
    const response = await rawRequest(portal.port, { method: "POST", path: "/api/v1/actions/keeper.rename",
      headers: { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": "application/json", Origin: portal.url },
      body: JSON.stringify({ request_id: `rename-${request++}`, args }) });
    return { status: response.status, body: JSON.parse(response.body) };
  };
  const snapshot = async () => JSON.parse((await rawRequest(portal.port, { path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token } })).body);
  const keeper = async (alias: string) => (await snapshot()).keepers.find((entry: { alias: string }) => entry.alias === alias);

  // The keeper's menu offers Rename just before its removal entry; the new name is the one thing the operator types.
  const shown = await keeper("desk");
  expect(shown.menu.map((item: { action: string }) => item.action)).toEqual(["keeper.unassign", "keeper.rename", "keeper.remove"]);
  expect(shown.menu[1]).toEqual({ action: "keeper.rename", args: { alias: "desk", inbox: shown.inbox }, label: "Rename",
    enabled: true, reason: null, input: "new_alias" });

  // Names that cannot be used are refused in plain words and nothing changes.
  expect((await rename({ alias: "desk", inbox: shown.inbox })).status).toBe(400);
  expect((await rename({ alias: "desk", new_alias: "other", inbox: shown.inbox })).body).toMatchObject({ ok: false, code: "keeper_alias_in_use",
    message: "Another keeper is already called other." });
  expect((await rename({ alias: "desk", new_alias: "two words", inbox: shown.inbox })).body).toMatchObject({ ok: false, code: "invalid_input" });
  expect((await rename({ alias: "desk", new_alias: "bureau", inbox: "not-the-inbox-shown" })).body).toMatchObject({ ok: false, code: "keeper_changed" });
  expect((await rename({ alias: "gone", new_alias: "bureau" })).body).toMatchObject({ ok: false, code: "keeper_not_found" });
  expect(registrar.listKeepers().map(entry => entry.alias).sort()).toEqual(["desk", "other"]);

  // One request renames it, with no confirmation step. Its room, its inbox and its conversation carry over.
  await registrar.messageKeeper({ alias: "desk", agent_id: "human:try-lead", body: "before the rename" });
  const renamed = await rename({ alias: "desk", new_alias: "Bureau", inbox: shown.inbox });
  expect(renamed.body).toMatchObject({ ok: true, result: { alias: "bureau", previous_alias: "desk", server_run: false, remote_title: null } });
  expect(registrar.getRoomKeeper(room.room_id)?.alias).toBe("bureau");
  const after = await keeper("bureau");
  expect(after).toMatchObject({ alias: "bureau", inbox: shown.inbox, rooms: [room.room_id] });
  expect(await keeper("desk")).toBeUndefined();
  const talk = registrar.readKeeperConversation("bureau", 10).messages.map(message => message.body);
  expect(talk[0]).toBe("before the rename");
  expect(talk.join(" ")).toContain("renamed this keeper from desk to bureau");
  // The room's timeline says so.
  expect(registrar.getRoomEvents({ room_id: room.room_id, limit: 20 }).map(event => event.payload?.body))
    .toContain("Keeper desk is now called bureau");
});

test("room management removes only the selected member or stopped worker and confirms exact room deletion", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const cwd = makeRoomDir("alpha");
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:fixture" });
  const beta = service.openRoom({ context_path: makeRoomDir("beta") });
  const roomId = room.room_id;
  const registrar = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => registrar.close());
  for (const alias of ["first", "second"]) registrar.registerKeeper({ alias, agent_id: `codex:${alias}`, endpoint: {
    transport: "codex_queue", address: alias, secret: null, harness_session_id: `harness:${alias}`,
    host_id: HOST, pid: 4242, process_started_at: AT
  } });
  service.setRoomKeeper({ room_id: roomId, agent_id: "human:operator", alias: "second" });
  service.setRoomKeeper({ room_id: beta.room_id, agent_id: "human:operator", alias: "second" });
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanups.push(() => store.close());
  store.addWorker({ worker_id: "w1", harness: "codex", cwd, permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: [] },
    "human:operator", AT);
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  let counter = 0;
  const post = (name: string, args: unknown, confirmed = true) => rawRequest(portal.port, {
    method: "POST", path: `/api/v1/actions/${name}`,
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: String(++counter), args, ...(confirmed ? { confirmed: true } : {}) })
  });
  const member = service.getRoomState({ room_id: roomId }).members.find(item => item.agent_id === "claude:fixture")!;
  const note = service.addNote({ room_id: roomId, agent_id: member.agent_id, body: "Kept until explicit deletion" });
  const deletion = { room_id: roomId, name: "alpha" };
  const removal = { room_id: roomId, worker_id: "w1" };
  const kick = { room_id: roomId, agent_id: member.agent_id, joined_at: member.joined_at };
  expect(await post("keeper.unassign", { room_id: roomId, alias: "first" })).toMatchObject({ status: 400 });
  expect(service.getRoomKeeper(roomId)?.alias).toBe("second");
  expect(await post("keeper.unassign", { room_id: roomId, alias: "second" }, false)).toMatchObject({ status: 200 });
  expect(service.getRoomKeeper(roomId)).toBeNull();
  expect(service.getRoomKeeper(beta.room_id)?.alias).toBe("second");
  expect(service.listKeepers().map(keeper => keeper.alias)).toContain("second");
  expect(await post("room.delete", deletion, false)).toMatchObject({ status: 409 });
  expect(await post("room.delete", deletion)).toMatchObject({ status: 409 });
  expect(await post("member.remove", { ...kick, joined_at: "prior" })).toMatchObject({ status: 409 });
  expect(await post("member.remove", kick, false)).toMatchObject({ status: 409 });
  expect(await post("member.remove", kick)).toMatchObject({ status: 200 });
  expect(service.getRoomState({ room_id: roomId }).members.some(item => item.agent_id === member.agent_id)).toBe(false);
  expect(service.listNotes({ room_id: roomId }).notes).toContainEqual(expect.objectContaining({ note_id: note.note_id }));
  expect(await post("worker.remove", removal)).toMatchObject({ status: 409 });
  const version = store.worker("w1")!.desired_version;
  expect(await post("worker.stop", { ...removal, desired_version: version + 1 })).toMatchObject({ status: 409 });
  expect(await post("worker.stop", { ...removal, room_id: beta.room_id, desired_version: version })).toMatchObject({ status: 409 });
  expect(await post("worker.stop", { ...removal, desired_version: version })).toMatchObject({ status: 200 });
  expect(await post("room.delete", deletion)).toMatchObject({ status: 409 });
  expect(await post("worker.remove", { ...removal, room_id: beta.room_id })).toMatchObject({ status: 400 });
  expect(await post("worker.remove", removal)).toMatchObject({ status: 200 });
  expect(await post("room.delete", { ...deletion, name: "other" })).toMatchObject({ status: 400 });
  expect(await post("room.delete", deletion)).toMatchObject({ status: 200 });
  expect(service.listRooms({ read_only: true }).rooms.some(item => item.room_id === roomId)).toBe(false);
  expect(service.listRooms({ read_only: true }).rooms.some(item => item.room_id === beta.room_id)).toBe(true);
  expect(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).toBe("{}");
});

test("confirmed member removal proves the exact worker exited before removing its record and member", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const cwd = makeRoomDir("alpha");
  const peer = makeRoomDir("beta");
  const otherRoom = service.openRoom({ context_path: peer }).room_id;
  const processFixture = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const pid = processFixture.pid!;
  const exit = once(processFixture, "exit");
  cleanups.push(async () => { processFixture.kill(); await exit; });
  const started = createSystemProcessInspector().inspect(pid)?.startTime;
  expect(started).toBeTruthy();
  const host = os.hostname();
  const { room_id } = service.joinPath({ context_path: cwd, agent_id: "codex:exact", process_metadata: {
    session_kind: "harness_cli", harness_name: "codex", harness_session_id: "harness:exact",
    host_id: host, harness_host_id: host, harness_pid: pid, harness_process_started_at: started!
  } });
  const pathInfo = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(pathInfo.database);
  cleanups.push(() => store.close());
  for (const [worker_id, folder] of [["exact-worker", cwd], ["other-worker", peer]]) {
    store.addWorker({ worker_id, harness: "codex", cwd: folder, env: [],
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" } }, "human:operator", AT);
  }
  store.recordGeneration({ worker_id: "exact-worker", generation: 1, pid, process_started_at: started!,
    pgid: pid, session_id: "exact", state: "idle", started_at: AT });
  const run = store.latestGeneration("exact-worker")!;
  const member = service.getRoomState({ room_id, read_only: true }).members.find(row => row.agent_id === "codex:exact")!;
  const args = { room_id, worker_id: "exact-worker", agent_id: member.agent_id, joined_at: member.joined_at,
    worker: workerRemovalFingerprint(store.worker("exact-worker")!, run, run.process_started_at) };
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  let id = 0;
  const post = (overrides = {}, confirmed = true) => rawRequest(portal.port, {
    method: "POST", path: "/api/v1/actions/worker.stop_remove",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: String(++id), args: { ...args, ...overrides }, ...(confirmed ? { confirmed } : {}) })
  });
  expect((await post({}, false)).status).toBe(409);
  expect((await post()).body).toContain("The rooms server is not running");
  fs.writeFileSync(pathInfo.lock, JSON.stringify({ pid: process.pid, process_started_at: getCurrentProcessStartedAt(), socket_path: null }));
  expect((await post({ room_id: otherRoom })).status).toBe(409);
  expect((await post({ worker: "0123456789abcdef" })).status).toBe(409);
  store.recordGeneration({ ...run, worker_id: "other-worker", session_id: "other" });
  expect((await post()).body).toContain("shares a process");
  store.endGeneration("other-worker", 1, AT, { reason: "fixture" });
  expect(store.worker("exact-worker")?.desired).toBe("running");

  const removing = post();
  for (let i = 0; store.worker("exact-worker")?.desired !== "stopped" && i < 200; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(store.worker("exact-worker")?.desired).toBe("stopped");
  expect(store.latestGeneration("exact-worker")?.ended_at).toBeNull();
  expect(service.getRoomState({ room_id, read_only: true }).members).toEqual(expect.arrayContaining([expect.objectContaining({ agent_id: member.agent_id })]));
  // Simulate the daemon's completion of the stop request. The portal must not send a signal itself.
  store.endGeneration("exact-worker", 1, AT, { reason: "fixture stop" });
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(store.worker("exact-worker")).not.toBeNull();
  processFixture.kill();
  await exit;
  expect(await removing).toMatchObject({ status: 200 });
  expect(store.worker("exact-worker")).toBeNull();
  expect(service.getRoomState({ room_id, read_only: true }).members).not.toEqual(expect.arrayContaining([expect.objectContaining({ agent_id: member.agent_id })]));
  expect(store.worker("other-worker")?.desired).toBe("running");
  expect(service.getRoomState({ room_id: otherRoom, read_only: true }).room.room_id).toBe(otherRoom);
}, 10_000);

test("room.close asks for confirmation, then closes the whole room and reports each member", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const cwd = makeRoomDir("alpha");
  const betaDir = makeRoomDir("beta");
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:fixture" });
  const beta = service.joinPath({ context_path: betaDir, agent_id: "codex:fixture" });
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanups.push(() => store.close());
  for (const [worker_id, folder] of [["w1", cwd], ["w2", betaDir]] as const) {
    store.addWorker({ worker_id, harness: "codex", cwd: folder,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: [] }, "human:operator", AT);
  }
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  let counter = 0;
  const post = async (args: unknown, confirmed = true) => {
    const response = await rawRequest(portal.port, {
      method: "POST", path: "/api/v1/actions/room.close",
      headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: `close-${++counter}`, args, ...(confirmed ? { confirmed: true } : {}) })
    });
    return { status: response.status, body: JSON.parse(response.body) };
  };
  const snapshot = await rawRequest(portal.port, { path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token } });
  const menu = JSON.parse(snapshot.body).rooms.find((entry: { id: string }) => entry.id === room.room_id).management_menu;
  expect(menu.map((item: { label: string }) => item.label)).toEqual(["Close room", "Delete room"]);
  const args = menu[1].args;
  expect(args).toMatchObject({ room_id: room.room_id, name: "alpha", then: "delete" });
  expect(await post(args, false)).toMatchObject({ status: 409, body: { code: "confirmation_required" } });
  expect(await post({ ...args, then: "shred" })).toMatchObject({ status: 400 });
  expect(await post({ ...args, members: "not-a-fingerprint" })).toMatchObject({ status: 400 });
  // Someone joins between the menu and the click: the confirmation no longer says who is there.
  const late = service.joinPath({ context_path: cwd, agent_id: "grok:late" });
  expect(await post(args)).toMatchObject({ body: { ok: false, message: expect.stringContaining("members or open work changed") } });
  service.leaveRoom({ room_id: late.room_id, agent_id: "grok:late" });
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
  expect(await post({ ...args, reason: "typed" })).toMatchObject({ status: 400 });
  vi.stubEnv("TT_ROOM_CLOSE_NOTICE_MS", "0");
  const closed = await post(args);
  expect(closed).toMatchObject({ status: 200, body: { ok: true, result: { room_id: room.room_id, outcome: "deleted", members: [
    { id: "claude:fixture", label: "claude fixtu", result: "removed from the room" },
    { id: "w1", label: "w1", result: "stopped and removed" }] } } });
  // A bare fixture enrollment has no process or wake route to notify.
  expect(closed.body.result.members[0]).not.toHaveProperty("told");
  expect(service.listRooms({ read_only: true }).rooms.map(item => item.room_id)).toEqual([beta.room_id]);
  expect(store.worker("w1")).toBeNull();
  expect(store.worker("w2")).toMatchObject({ desired: "running" });
  expect(service.getRoomState({ room_id: beta.room_id }).members.some(item => item.agent_id === "codex:fixture")).toBe(true);
  expect(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).toBe("{}");
});

test("the shipped theme offer shelves Lens and disables the switcher in Orrery", async () => {
  const { dataDir } = makeFixture();
  const themes = discoverSwitchableBuiltinThemes();
  expect(themes.map(theme => theme.manifest.name)).toEqual(["orrery"]);
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery"), themes });
  const headers = { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" };
  const meta = await rawRequest(portal.port, { path: "/api/v1/meta", headers });
  expect(JSON.parse(meta.body)).toMatchObject({ theme: { name: "orrery" }, themes: [] });
  const response = await rawRequest(portal.port, {
    method: "POST", path: "/api/v1/theme", headers, body: JSON.stringify({ theme: "lens" })
  });
  expect(response.status).toBe(403);
  expect(JSON.parse(response.body)).toMatchObject({ ok: false, code: "switching_disabled" });
});

test("in-portal theme switching keeps auth, enforces manifests per active theme, closes SSE streams, and persists the choice", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const room = service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:fixture" });
  const orrery = resolveBuiltinThemeByName("orrery");
  const lens = resolveBuiltinThemeByName("lens");
  const basic = resolveBuiltinThemeByName("basic");
  const portal = await startServer(dataDir, { theme: orrery, themes: [orrery, lens] });

  // Static assets always carry Cache-Control: no-store so "/" never serves a stale theme.
  for (const assetPath of ["/", "/theme.css", "/portal.js"]) {
    const res = await rawRequest(portal.port, { path: assetPath, headers: { Host: portal.host } });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
  }

  // Initial state: orrery active, themes lists [orrery, lens], workers/shared_goals present.
  const meta1 = await rawRequest(portal.port, { path: "/api/v1/meta", headers: { Host: portal.host, "X-Portal-Token": portal.token } });
  expect(JSON.parse(meta1.body)).toMatchObject({
    theme: { name: "orrery" },
    themes: [{ name: "orrery", title: "Orrery" }, { name: "lens", title: "Lens" }]
  });
  const snap1 = await rawRequest(portal.port, { path: "/api/v1/snapshot", headers: { Host: portal.host, "X-Portal-Token": portal.token } });
  expect(JSON.parse(snap1.body)).toHaveProperty("workers");
  expect(JSON.parse(snap1.body)).toHaveProperty("shared_goals");

  // Open an SSE stream and verify no-op switch to the active theme keeps it open.
  let sseClosed = false;
  const sseReq = await new Promise<http.ClientRequest>((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: portal.port,
      method: "GET",
      path: "/api/v1/events?after=0",
      headers: { Host: portal.host, "X-Portal-Token": portal.token }
    }, res => {
      res.resume();
      res.once("end", () => { sseClosed = true; });
      res.once("close", () => { sseClosed = true; });
      resolve(req);
    });
    req.on("error", reject);
    req.end();
  });
  cleanups.push(() => { sseReq.destroy(); });
  const switchTheme = (body: unknown, extraHeaders: Record<string, string> = {}) => rawRequest(portal.port, {
    method: "POST",
    path: "/api/v1/theme",
    headers: {
      Host: portal.host,
      Origin: portal.url,
      "X-Portal-Token": portal.token,
      "Content-Type": "application/json",
      ...extraHeaders
    },
    body: JSON.stringify(body)
  });

  // Origin, auth, and unknown-theme checks.
  expect((await switchTheme({ theme: "lens" }, { Origin: "http://evil.example" })).status).toBe(403);
  expect((await switchTheme({ theme: "lens" }, { "X-Portal-Token": "wrong" })).status).toBe(401);
  expect((await switchTheme({ theme: "basic" }))).toMatchObject({ status: 400 });
  expect(JSON.parse((await switchTheme({ theme: "orrery" })).body)).toMatchObject({ ok: true, changed: false, theme: { name: "orrery" } });
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(sseClosed).toBe(false);

  // Switch to lens: same token, persists choice, closes open SSE stream, serves Lens HTML with no-store.
  const switched = await switchTheme({ theme: "lens" });
  expect(switched.status).toBe(200);
  expect(JSON.parse(switched.body)).toMatchObject({ ok: true, changed: true, theme: { name: "lens", title: "Lens" } });
  expect(portal.theme).toBe("lens");
  expect(readLastPortalTheme(dataDir)).toBe("lens");
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(sseClosed).toBe(true);

  const lensIndex = await rawRequest(portal.port, { path: "/", headers: { Host: portal.host } });
  expect(lensIndex.status).toBe(200);
  expect(lensIndex.headers["cache-control"]).toBe("no-store");
  expect(lensIndex.body).toContain("<title>Lens</title>");

  // Manifest enforced for lens: workers/shared_goals omitted.
  const snap2 = await rawRequest(portal.port, { path: "/api/v1/snapshot", headers: { Host: portal.host, "X-Portal-Token": portal.token } });
  const snap2Body = JSON.parse(snap2.body);
  expect(snap2Body.workers).toBeUndefined();
  expect(snap2Body.shared_goals).toBeUndefined();

  // Manifest action enforcement after a switch: switching into a theme without room.message refuses it as undeclared.
  const readOnlyLens = {
    ...lens,
    manifest: { ...lens.manifest, uses: { ...lens.manifest.uses, actions: [] }, optional: { ...lens.manifest.optional, actions: [] } }
  };
  const scopedPortal = await startServer(dataDir, { theme: orrery, themes: [orrery, readOnlyLens] });
  const allowedInOrrery = await rawRequest(scopedPortal.port, {
    method: "POST",
    path: "/api/v1/actions/room.message",
    headers: { Host: scopedPortal.host, Origin: scopedPortal.url, "X-Portal-Token": scopedPortal.token, "Content-Type": "application/json", "X-Portal-Theme": "orrery" },
    body: JSON.stringify({ request_id: "orrery-ok", args: { room_id: room.room_id, body: "posted from orrery" } })
  });
  expect(allowedInOrrery.status).toBe(200);
  expect((await rawRequest(scopedPortal.port, {
    method: "POST",
    path: "/api/v1/theme",
    headers: { Host: scopedPortal.host, Origin: scopedPortal.url, "X-Portal-Token": scopedPortal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ theme: "lens" })
  })).status).toBe(200);
  const refusedAfterSwitch = await rawRequest(scopedPortal.port, {
    method: "POST",
    path: "/api/v1/actions/room.message",
    headers: { Host: scopedPortal.host, Origin: scopedPortal.url, "X-Portal-Token": scopedPortal.token, "Content-Type": "application/json", "X-Portal-Theme": "lens" },
    body: JSON.stringify({ request_id: "lens-denied", args: { room_id: room.room_id, body: "must be refused" } })
  });
  expect(refusedAfterSwitch.status).toBe(403);
  expect(JSON.parse(refusedAfterSwitch.body)).toMatchObject({ ok: false, code: "undeclared_action" });

  // Stale tab sending X-Portal-Theme: orrery gets 409 theme_changed before executing the action.
  const beforeEvents = service.getRecentRoomEvents({ room_id: room.room_id, event_types: ["message_sent"], limit: 10 }).length;
  const staleSend = await rawRequest(portal.port, {
    method: "POST",
    path: "/api/v1/actions/room.message",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json", "X-Portal-Theme": "orrery" },
    body: JSON.stringify({ request_id: "stale-msg", args: { room_id: room.room_id, body: "should not post" } })
  });
  expect(staleSend.status).toBe(409);
  expect(JSON.parse(staleSend.body)).toMatchObject({ ok: false, code: "theme_changed", theme: "lens" });
  expect(service.getRecentRoomEvents({ room_id: room.room_id, event_types: ["message_sent"], limit: 10 })).toHaveLength(beforeEvents);

  // Switching back to orrery restores orrery's data/action manifest and updates portal-state.json.
  expect((await switchTheme({ theme: "orrery" })).status).toBe(200);
  expect(readLastPortalTheme(dataDir)).toBe("orrery");
  const snap3 = await rawRequest(portal.port, { path: "/api/v1/snapshot", headers: { Host: portal.host, "X-Portal-Token": portal.token } });
  expect(JSON.parse(snap3.body)).toHaveProperty("workers");

  // Starting with --theme basic allows switching out to orrery/lens while refusing actions under basic.
  const basicPortal = await startServer(dataDir, { theme: basic, themes: [orrery, lens] });
  const basicAction = await rawRequest(basicPortal.port, {
    method: "POST",
    path: "/api/v1/actions/room.message",
    headers: { Host: basicPortal.host, Origin: basicPortal.url, "X-Portal-Token": basicPortal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: "basic-msg", args: { room_id: room.room_id, body: "blocked" } })
  });
  expect(basicAction.status).toBe(403);
  expect(JSON.parse(basicAction.body)).toMatchObject({ ok: false, code: "undeclared_action" });
  const basicOut = await rawRequest(basicPortal.port, {
    method: "POST",
    path: "/api/v1/theme",
    headers: { Host: basicPortal.host, Origin: basicPortal.url, "X-Portal-Token": basicPortal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ theme: "orrery" })
  });
  expect(basicOut.status).toBe(200);
  expect(basicPortal.theme).toBe("orrery");

  // Single/custom theme run disables switching completely.
  const singlePortal = await startServer(dataDir, { theme: basic });
  const singleMeta = await rawRequest(singlePortal.port, { path: "/api/v1/meta", headers: { Host: singlePortal.host, "X-Portal-Token": singlePortal.token } });
  expect(JSON.parse(singleMeta.body).themes).toEqual([]);
  const singleSwitch = await rawRequest(singlePortal.port, {
    method: "POST",
    path: "/api/v1/theme",
    headers: { Host: singlePortal.host, Origin: singlePortal.url, "X-Portal-Token": singlePortal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ theme: "orrery" })
  });
  expect(singleSwitch.status).toBe(403);
  expect(JSON.parse(singleSwitch.body)).toMatchObject({ ok: false, code: "switching_disabled" });
});

test("theme-specific assets stay loadable across switches, GET/SSE are fenced, and interleaved action bodies recheck activeTheme", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const room = service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:fixture" });
  const orrery = resolveBuiltinThemeByName("orrery");
  const lens = resolveBuiltinThemeByName("lens");
  const portal = await startServer(dataDir, { theme: orrery, themes: [orrery, lens] });

  // Switch to lens, then verify Orrery's theme-scoped assets still resolve (no mid-load 404) while traversal/manifest stay refused.
  expect((await rawRequest(portal.port, {
    method: "POST",
    path: "/api/v1/theme",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ theme: "lens" })
  })).status).toBe(200);

  const orreryScript = await rawRequest(portal.port, { path: "/themes/orrery/theme.js", headers: { Host: portal.host } });
  expect(orreryScript.status).toBe(200);
  expect(orreryScript.headers["cache-control"]).toBe("no-store");
  expect((await rawRequest(portal.port, { path: "/themes/orrery/theme.json", headers: { Host: portal.host } })).status).toBe(403);
  expect((await rawRequest(portal.port, { path: "/themes/orrery/../lens/app.js", headers: { Host: portal.host } })).status).toBe(403);
  expect((await rawRequest(portal.port, { path: "/themes/unknown/app.js", headers: { Host: portal.host } })).status).toBe(404);

  // Server fences GET and SSE endpoints against a stale X-Portal-Theme header and stamps active X-Portal-Theme.
  for (const readPath of ["/api/v1/snapshot", "/api/v1/events?after=0", `/api/v1/rooms/${room.room_id}/messages`, "/api/v1/keepers/desk/messages"]) {
    const stale = await rawRequest(portal.port, {
      path: readPath,
      headers: { Host: portal.host, "X-Portal-Token": portal.token, "X-Portal-Theme": "orrery" }
    });
    expect(stale.status, readPath).toBe(409);
    expect(stale.headers["x-portal-theme"]).toBe("lens");
    expect(JSON.parse(stale.body)).toMatchObject({ ok: false, code: "theme_changed", theme: "lens" });
  }
  const freshSnap = await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token, "X-Portal-Theme": "lens" }
  });
  expect(freshSnap.status).toBe(200);
  expect(freshSnap.headers["x-portal-theme"]).toBe("lens");

  // Switch back to orrery, then interleave a theme switch while an action's request body is mid-flight.
  expect((await rawRequest(portal.port, {
    method: "POST",
    path: "/api/v1/theme",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ theme: "orrery" })
  })).status).toBe(200);

  const payload = JSON.stringify({ request_id: "interleaved-1", args: { room_id: room.room_id, body: "must not post" } });
  const split = Math.floor(payload.length / 2);
  const interleavedResponse = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: portal.port,
      method: "POST",
      path: "/api/v1/actions/room.message",
      headers: {
        Host: portal.host,
        Origin: portal.url,
        "X-Portal-Token": portal.token,
        "X-Portal-Theme": "orrery",
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(payload))
      }
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.write(payload.slice(0, split));
    // Give the server a tick to enter readBoundedBody(), then switch themes before sending the rest of the body.
    setTimeout(() => {
      void rawRequest(portal.port, {
        method: "POST",
        path: "/api/v1/theme",
        headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
        body: JSON.stringify({ theme: "lens" })
      }).then(switched => {
        expect(switched.status).toBe(200);
        req.end(payload.slice(split));
      }, reject);
    }, 20);
  });
  expect(interleavedResponse.status).toBe(409);
  expect(JSON.parse(interleavedResponse.body)).toMatchObject({ ok: false, code: "theme_changed", theme: "lens" });
  expect(service.getRecentRoomEvents({ room_id: room.room_id, event_types: ["message_sent"], limit: 10 })).toEqual([]);
});

test("room.message supports deduped to_agent_ids, delivery_hint, and enforces member validation server-side", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const dir = makeRoomDir("multi");
  const joinedA = service.joinPath({ context_path: dir, agent_id: "claude:1111aaaa" });
  service.joinPath({ context_path: dir, agent_id: "codex:2222bbbb" });
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  const post = (requestId: string, args: Record<string, unknown>) => rawRequest(portal.port, {
    method: "POST",
    path: "/api/v1/actions/room.message",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: requestId, args })
  });

  // Multi-recipient send dedupes ids and accepts delivery_hint: "interrupt".
  const okMulti = await post("multi-1", {
    room_id: joinedA.room_id,
    body: "check both",
    to_agent_ids: ["claude:1111aaaa", "codex:2222bbbb", "claude:1111aaaa"],
    delivery_hint: "interrupt"
  });
  expect(okMulti.status).toBe(200);
  expect(JSON.parse(okMulti.body)).toMatchObject({ ok: true, result: { event_seq: expect.any(Number) } });
  const events = service.getRecentRoomEvents({ room_id: joinedA.room_id, event_types: ["message_sent"], limit: 5 });
  expect(events.at(-1)?.to_agent_id).toBeNull();
  expect(events.at(-1)?.payload).toMatchObject({
    body: "check both",
    recipients: ["claude:1111aaaa", "codex:2222bbbb"],
    delivery_hint: "interrupt"
  });

  // Mutually exclusive to_agent_id + to_agent_ids, empty array, bad delivery_hint, and unknown member are refused.
  expect((await post("bad-both", {
    room_id: joinedA.room_id, body: "nope", to_agent_id: "claude:1111aaaa", to_agent_ids: ["codex:2222bbbb"]
  })).status).toBe(400);
  expect((await post("bad-empty", { room_id: joinedA.room_id, body: "nope", to_agent_ids: [] })).status).toBe(400);
  expect((await post("bad-hint", { room_id: joinedA.room_id, body: "nope", delivery_hint: "urgent" })).status).toBe(400);
  const badMember = await post("bad-member", { room_id: joinedA.room_id, body: "nope", to_agent_ids: ["claude:departed"] });
  expect(badMember.status).toBe(409);
  expect(JSON.parse(badMember.body)).toMatchObject({ ok: false, code: "unknown_recipient" });
});

test("keeper.message rejects a replaced keeper inbox in the same transaction without recording the message", async () => {
  const { dataDir, makeRoomDir } = makeFixture();
  const service = new TalkingStickService({
    dataDir, hostId: HOST, keeperSessionProof: () => true,
    processLivenessChecker: () => "alive",
    nativeWakeTransport: { deliver: () => ({ outcome: "queued" }) }
  });
  cleanups.push(() => service.close());
  service.joinPath({ context_path: makeRoomDir("alpha"), agent_id: "claude:1111aaaa", process_metadata: { display_name: "reviewer" } });
  const register = (session: string) => service.registerKeeper({
    alias: "desk",
    agent_id: `claude:${session}`,
    endpoint: {
      harness_session_id: `harness:${session}`, host_id: HOST, pid: 5001, process_started_at: AT,
      transport: "claude_inbox", address: path.join(dataDir, `${session}.sock`), secret: "s"
    }
  });
  register("first");
  const firstInbox = service.readKeeperConversation("desk", 10).inbox!;
  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  const snap = JSON.parse((await rawRequest(portal.port, {
    path: "/api/v1/snapshot",
    headers: { Host: portal.host, "X-Portal-Token": portal.token }
  })).body);
  expect(snap.rooms[0].agents[0]).toMatchObject({ id: "claude:1111aaaa", display_name: "reviewer" });

  const postKeeper = (requestId: string, args: Record<string, unknown>) => rawRequest(portal.port, {
    method: "POST",
    path: "/api/v1/actions/keeper.message",
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: requestId, args })
  });

  // Matching inbox succeeds and records the message on the first session's conversation.
  const ok = await postKeeper("km-1", { alias: "desk", body: "for first session", inbox: firstInbox });
  expect(ok.status).toBe(200);
  expect(JSON.parse(ok.body)).toMatchObject({ ok: true, result: { request_id: expect.any(String) } });
  expect(service.readKeeperConversation("desk", 10).messages.map(m => m.body)).toEqual(["for first session"]);

  // Replace the alias with a new session before the next POST arrives with the old inbox.
  service.unregisterKeeper({ alias: "desk", agent_id: "human:tester" });
  register("second");
  const secondInbox = service.readKeeperConversation("desk", 10).inbox!;
  expect(secondInbox).not.toBe(firstInbox);

  const stale = await postKeeper("km-2", { alias: "desk", body: "do not leak to second", inbox: firstInbox });
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.body)).toMatchObject({ ok: false, code: "keeper_changed" });
  // Zero messages were recorded on the replacement session's conversation.
  expect(service.readKeeperConversation("desk", 10).messages).toEqual([]);

  // Current inbox succeeds.
  const fresh = await postKeeper("km-3", { alias: "desk", body: "for second session", inbox: secondInbox });
  expect(fresh.status).toBe(200);
  expect(service.readKeeperConversation("desk", 10).messages.map(m => m.body)).toEqual(["for second session"]);
});

function buildFixture(id: string, label = id) {
  return { id, version: "1.2.3", commit: null, built_at: null, label };
}

test("a resumed portal keeps the session token, writes no launch file and refuses the launch route", async () => {
  const { dataDir } = makeFixture();
  const token = "ab".repeat(32);
  const portal = await startServer(dataDir, { token, resumed: true });
  expect(portal.token).toBe(token);
  expect(portal.launchFilePath).toBe("");
  expect(fs.existsSync(path.join(dataDir, "portal-launch"))).toBe(false);
  const read = await rawRequest(portal.port, { path: "/api/v1/meta", headers: { Host: portal.host, "X-Portal-Token": token } });
  expect(read.status).toBe(200);
  const launch = await rawRequest(portal.port, { method: "POST", path: "/launch",
    headers: { Host: portal.host, Origin: "null", "Content-Type": "application/x-www-form-urlencoded" }, body: `code=${"0".repeat(64)}` });
  expect(launch.status).toBe(403);
  // A token is only ever one this program made.
  await expect(createPortalServer({ dataDir, theme: resolveBuiltinThemeByName("basic"), token: "short" })).rejects.toThrow(/session token/);
  // Without `resumed`, a given token still gets the usual one-time launch file.
  const first = await startServer(dataDir, { token });
  expect(fs.existsSync(first.launchFilePath)).toBe(true);
});

test("the portal reports its build to every theme and announces a different build on disk", async () => {
  const { dataDir } = makeFixture();
  let disk = buildFixture("one", "1.2.3 · aaaaaaa");
  const portal = await startServer(dataDir, { build: buildFixture("one", "1.2.3 · aaaaaaa"), readDiskBuild: () => disk,
    restart: () => {}, updater: null, streamOptions: { eventPollMs: 20, modelPollMs: 20 } });
  const headers = { Host: portal.host, "X-Portal-Token": portal.token };
  const meta = JSON.parse((await rawRequest(portal.port, { path: "/api/v1/meta", headers })).body);
  expect(meta.build).toEqual({ id: "one", label: "1.2.3 · aaaaaaa", version: "1.2.3", commit: null });
  expect(meta.catalogue.actions).toContainEqual({ name: "portal.restart", confirm: true });
  const snapshot = JSON.parse((await rawRequest(portal.port, { path: "/api/v1/snapshot", headers })).body);
  // Basic declares no actions and still learns what it runs on.
  expect(snapshot.portal).toEqual({ build: meta.build, disk_build: null, update: null, menu: [{
    action: "portal.restart", args: { build: "one" }, label: "Restart portal", enabled: true, reason: null,
    effect: "Restart the portal", note: "This page reconnects by itself. Rooms, workers and the rooms server are not touched." }] });

  const sse = await connectSse(portal.port, portal.token, `?after=${snapshot.rev}&launch=${snapshot.launch}`);
  cleanups.push(() => sse.close());
  disk = buildFixture("two", "1.2.3 · bbbbbbb");
  const events = await sse.waitFor(seen => seen.some(event => event.kind === "portal"));
  expect(events.find(event => event.kind === "portal")!.payload).toMatchObject({
    build: { id: "one" }, disk_build: { id: "two", label: "1.2.3 · bbbbbbb" },
    menu: [{ action: "portal.restart", args: { build: "two" }, effect: "Restart the portal on 1.2.3 · bbbbbbb" }] });
});

test("portal.restart restarts onto the build that was shown and is not offered where nothing can restart the portal", async () => {
  const { dataDir } = makeFixture();
  const orrery = resolveBuiltinThemeByName("orrery");
  let disk = buildFixture("two");
  const restart = vi.fn();
  const portal = await startServer(dataDir, { theme: orrery, build: buildFixture("one"), readDiskBuild: () => disk, restart, updater: null });
  const post = (target: PortalServerHandle, data: unknown) => rawRequest(target.port, { method: "POST", path: "/api/v1/actions/portal.restart",
    headers: { Host: target.host, "X-Portal-Token": target.token, "Content-Type": "application/json", Origin: target.url },
    body: JSON.stringify(data) });

  // Restarting interrupts the open view, so it requires confirmation.
  const unconfirmed = await post(portal, { request_id: "unconfirmed", args: { build: "two" } });
  expect(unconfirmed.status).toBe(409);
  expect(JSON.parse(unconfirmed.body)).toMatchObject({ code: "confirmation_required" });
  expect(restart).not.toHaveBeenCalled();

  // The operator confirmed a restart onto "one"; "two" is on disk now, so they are shown that first.
  const stale = await post(portal, { request_id: "stale", args: { build: "one" }, confirmed: true });
  expect(stale.status).toBe(400);
  expect(JSON.parse(stale.body).message).toMatch(/build on disk changed/);
  expect(restart).not.toHaveBeenCalled();

  const [first, repeat] = await Promise.all([
    post(portal, { request_id: "go", args: { build: "two" }, confirmed: true }),
    post(portal, { request_id: "go", args: { build: "two" }, confirmed: true })]);
  expect(JSON.parse(first.body)).toEqual({ ok: true, result: { restarting: true, from: "one", to: "two" } });
  expect(repeat.body).toBe(first.body);
  // One request restarts once, however often the page repeats it.
  expect(restart).toHaveBeenCalledTimes(1);
  expect((await post(portal, { request_id: "bad", args: { build: "two", extra: true }, confirmed: true })).status).toBe(400);

  // A portal nobody can start again offers no restart and refuses one.
  const fixed = await startServer(dataDir, { theme: orrery, build: buildFixture("one"), readDiskBuild: () => disk });
  const snapshot = JSON.parse((await rawRequest(fixed.port, { path: "/api/v1/snapshot",
    headers: { Host: fixed.host, "X-Portal-Token": fixed.token } })).body);
  expect(snapshot.portal).toMatchObject({ disk_build: { id: "two" }, menu: [] });
  const refused = await post(fixed, { request_id: "none", args: { build: "two" }, confirmed: true });
  expect(refused.status).toBe(409);
  expect(JSON.parse(refused.body).message).toMatch(/cannot restart itself/);

  // The read-only theme never declared the action.
  const basic = await startServer(dataDir, { build: buildFixture("one"), readDiskBuild: () => disk, restart, updater: null });
  expect(JSON.parse((await post(basic, { request_id: "basic", args: { build: "two" }, confirmed: true })).body)).toMatchObject({ code: "undeclared_action" });
  expect(restart).toHaveBeenCalledTimes(1);
});

test("the update actions drive one updater: check, build, a confirmed install, and nothing where it cannot run", async () => {
  const { dataDir } = makeFixture();
  const orrery = resolveBuiltinThemeByName("orrery");
  const scratch: string[] = [];
  cleanups.push(() => { for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true }); });
  const checkout = updateCheckoutFixture(scratch);
  const from = checkout.head();
  const restarts: string[] = [];
  let serverPid = 100;
  let server = { id: readBuildInfo(checkout.root).id, pid: serverPid };
  // The server restart waits here, so the test can act while the install is under way.
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const restartPortal = vi.fn();
  const updater = new PortalUpdater({ root: checkout.root, dataDir, restartPortal, platform: "darwin",
    readServerProgram: () => [process.execPath, path.join(checkout.root, "dist", "cli.js"), "server", "run"],
    restartServer: async () => { await held; server = { id: readBuildInfo(checkout.root).id, pid: ++serverPid }; restarts.push(server.id); },
    readServerBuild: () => server, readActivity: () => ({ busy: ["claude-a"], running: 1 }), serverWaitMs: 300, pollMs: 10 });
  const portalRestarted = vi.fn();
  const portal = await startServer(dataDir, { theme: orrery, build: buildFixture("one"), restart: portalRestarted, updater,
    streamOptions: { eventPollMs: 20, modelPollMs: 20 } });
  const headers = { Host: portal.host, "X-Portal-Token": portal.token, "Content-Type": "application/json", Origin: portal.url };
  let request = 0;
  const post = async (name: string, args: unknown, confirmed = false) => {
    const answer = await rawRequest(portal.port, { method: "POST", path: `/api/v1/actions/${name}`, headers,
      body: JSON.stringify({ request_id: `update-${++request}`, args, ...(confirmed ? { confirmed: true } : {}) }) });
    return { status: answer.status, body: JSON.parse(answer.body) };
  };
  const update = async () => JSON.parse((await rawRequest(portal.port, { path: "/api/v1/snapshot", headers })).body).portal.update;
  const until = async (phase: string) => {
    for (let i = 0; i < 600 && (await update()).phase !== phase; i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect((await update()).phase).toBe(phase);
  };

  const meta = JSON.parse((await rawRequest(portal.port, { path: "/api/v1/meta", headers })).body);
  expect(meta.catalogue.actions).toEqual(expect.arrayContaining([
    { name: "portal.update.check", confirm: false }, { name: "portal.update.build", confirm: false },
    { name: "portal.update.install", confirm: true }, { name: "portal.update.discard", confirm: false }]));
  expect(await update()).toMatchObject({ phase: "idle", menu: [{ action: "portal.update.check", enabled: true }] });

  const to = checkout.publish("Second", () => checkout.pack("1.0.1"));
  expect(await post("portal.update.check", {})).toEqual({ status: 200, body: { ok: true, result: { phase: "available", message: "1 new commit on origin/master." } } });
  // Arguments are exact: a full commit, nothing extra.
  expect((await post("portal.update.build", { to: "master" })).status).toBe(400);
  expect((await post("portal.update.build", { to, extra: 1 })).status).toBe(400);
  expect((await post("portal.update.check", { fetch: false })).status).toBe(400);
  expect(await post("portal.update.build", { to })).toMatchObject({ status: 200, body: { result: { phase: "building" } } });
  await until("ready");

  const install = (await update()).menu[0] as { action: string; args: { from: string; to: string; confirm: string }; note: string };
  expect(install).toMatchObject({ action: "portal.update.install", args: { from, to } });
  expect(install.note).toMatch(/^Interrupts claude-a mid-turn\. 1 running worker restarts in the same session\./);
  // Installing needs the operator's confirmation, and the confirmation that was shown.
  expect(await post("portal.update.install", install.args)).toMatchObject({ status: 409, body: { code: "confirmation_required" } });
  expect((await post("portal.update.install", { ...install.args, confirm: "0".repeat(16) }, true)).status).toBe(400);
  expect((await post("portal.update.install", { from, to }, true)).status).toBe(400);
  expect(restarts).toEqual([]);
  expect(checkout.head()).toBe(from);
  expect(await post("portal.update.install", install.args, true)).toMatchObject({ status: 200, body: { result: { phase: "installing" } } });
  // The new build is on disk but the server does not run it yet: Restart portal is off and refused, so it cannot cut the install short.
  await until("installing");
  const during = JSON.parse((await rawRequest(portal.port, { path: "/api/v1/snapshot", headers })).body).portal;
  expect(during.menu).toMatchObject([{ action: "portal.restart", enabled: false, reason: "Update installing" }]);
  const early = await post("portal.restart", during.menu[0].args, true);
  expect(early).toMatchObject({ status: 409, body: { code: "target_active", message: expect.stringMatching(/update is being installed/) } });
  expect(portalRestarted).not.toHaveBeenCalled();
  release();
  await until("idle");
  expect(checkout.head()).toBe(to);
  expect(restarts).toEqual([readBuildInfo(checkout.root).id]);
  expect(restartPortal).toHaveBeenCalledTimes(1);
  expect((await update()).last).toMatchObject({ ok: true, from, to });

  // A portal with no updater shows no update section and refuses the actions; the read-only theme never declared them.
  const none = await startServer(dataDir, { theme: orrery, build: buildFixture("one"), restart: () => {}, updater: null });
  const refused = await rawRequest(none.port, { method: "POST", path: "/api/v1/actions/portal.update.check",
    headers: { ...headers, Host: none.host, "X-Portal-Token": none.token, Origin: none.url }, body: JSON.stringify({ request_id: "none", args: {} }) });
  expect(refused.status).toBe(409);
  expect(JSON.parse(refused.body).message).toBe("This installation is not updated from the portal.");
  const basic = await startServer(dataDir, { build: buildFixture("one"), restart: () => {}, updater });
  const undeclared = await rawRequest(basic.port, { method: "POST", path: "/api/v1/actions/portal.update.check",
    headers: { ...headers, Host: basic.host, "X-Portal-Token": basic.token, Origin: basic.url }, body: JSON.stringify({ request_id: "basic", args: {} }) });
  expect(JSON.parse(undeclared.body)).toMatchObject({ code: "undeclared_action" });
});

test("portal server runs quiet background update checks when scheduled and stops them on close", async () => {
  const { dataDir } = makeFixture();
  const orrery = resolveBuiltinThemeByName("orrery");
  const checkQuiet = vi.fn(async () => {});
  const updater = {
    unavailable: () => null,
    installing: () => false,
    view: () => ({ phase: "idle", message: "", log: "", last: null, menu: [] }),
    checkQuiet
  } as unknown as PortalUpdater;
  const portal = await startServer(dataDir, {
    theme: orrery,
    build: buildFixture("one"),
    restart: () => {},
    updater,
    updateCheckInitialDelayMs: 15,
    updateCheckIntervalMs: 40
  });
  for (let i = 0; i < 40 && checkQuiet.mock.calls.length < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  expect(checkQuiet.mock.calls.length).toBeGreaterThanOrEqual(2);
  await portal.close();
  const afterClose = checkQuiet.mock.calls.length;
  await new Promise(resolve => setTimeout(resolve, 90));
  expect(checkQuiet.mock.calls.length).toBe(afterClose);
});

test("worker.ack_reminder requires declaration, confirmation, operator identity, live server and exact held token", async () => {
  const { dataDir, makeRoomDir } = makeFixture();
  const cwd = makeRoomDir("alpha");
  const service = new TalkingStickService({ dataDir, hostId: HOST });
  cleanups.push(() => service.close());
  const { room_id: roomId } = service.joinPath({
    context_path: cwd, agent_id: "codex:wk",
    process_metadata: { harness_session_id: "harness:wk-1", host_id: HOST, pid: process.pid, process_started_at: AT }
  });
  const paths = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(paths.database);
  cleanups.push(() => store.close());
  store.addWorker({ worker_id: "w-codex", harness: "codex", cwd, permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: [] },
    "human:operator", AT);
  store.recordGeneration({ worker_id: "w-codex", generation: 1, pid: process.pid, process_started_at: AT, pgid: process.pid,
    session_id: "harness:wk-1", state: "idle", started_at: AT });
  service.registerNativeWakeEndpoint({
    room_id: roomId, agent_id: "codex:wk", transport: "server",
    address: `${paths.legacySocket}#w-codex@1`, secret: "fixture-secret",
    harness_session_id: "harness:wk-1", host_id: HOST
  });
  service.joinPath({ context_path: cwd, agent_id: "human:operator" });
  const first = service.sendMessage({ room_id: roomId, agent_id: "human:operator", to_agent_id: "codex:wk", body: "first task" });
  const token = "abcd2345";
  service.db.prepare(`INSERT INTO native_delivery_batches
    (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'managed_written', ?)`).run(
    token, roomId, "codex:wk", "harness:wk-1", HOST, JSON.stringify([first.event_seq]), AT
  );
  service.db.prepare(`UPDATE member_wake_endpoints SET awaiting_wait = 1, batch_id = ?, batch_started_at = ?
    WHERE room_id = ? AND agent_id = ?`).run(token, AT, roomId, "codex:wk");
  service.sendMessage({ room_id: roomId, agent_id: "human:operator", to_agent_id: "codex:wk", body: "second task" });

  const orrery = resolveBuiltinThemeByName("orrery");
  const portal = await startServer(dataDir, { theme: orrery });
  const basic = await startServer(dataDir, { theme: resolveBuiltinThemeByName("basic") });
  const post = (target: PortalServerHandle, data: unknown, origin = target.url) => rawRequest(target.port, {
    method: "POST", path: "/api/v1/actions/worker.ack_reminder",
    headers: { Host: target.host, Origin: origin, "X-Portal-Token": target.token, "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });

  const meta = JSON.parse((await rawRequest(portal.port, {
    path: "/api/v1/meta", headers: { Host: portal.host, "X-Portal-Token": portal.token }
  })).body);
  expect(meta.catalogue.actions).toContainEqual({ name: "worker.ack_reminder", confirm: true });

  // Basic never declared the action; cross-origin is refused; unconfirmed and bad args are refused.
  const validArgs = { room_id: roomId, worker_id: "w-codex", token };
  expect((await post(basic, { request_id: "basic-1", args: validArgs, confirmed: true })).status).toBe(403);
  expect((await post(portal, { request_id: "xorigin-1", args: validArgs, confirmed: true }, "https://evil.example")).status).toBe(403);
  expect(JSON.parse((await post(portal, { request_id: "unconfirmed-1", args: validArgs })).body))
    .toMatchObject({ ok: false, code: "confirmation_required" });
  expect((await post(portal, { request_id: "no-room-1", args: { worker_id: "w-codex", token }, confirmed: true })).status).toBe(400);
  expect((await post(portal, { request_id: "extra-1", args: { ...validArgs, text: "injected" }, confirmed: true })).status).toBe(400);
  expect((await post(portal, { request_id: "bad-tok-1", args: { room_id: roomId, worker_id: "w-codex", token: "bad token" }, confirmed: true })).status).toBe(400);

  // Without a live server daemon, steering is refused cleanly.
  const noDaemon = await post(portal, { request_id: "no-daemon-1", args: validArgs, confirmed: true });
  expect(noDaemon.status).toBe(409);
  expect(JSON.parse(noDaemon.body)).toMatchObject({ ok: false, code: "server_not_running" });
  expect(store.pendingControlRequests()).toEqual([]);

  // A non-operator caller cannot execute worker.ack_reminder.
  const agentActions = new PortalActions(dataDir, new Set(["worker.ack_reminder"]), Date.now, 1000, undefined,
    { agent_id: "codex:wk", process_metadata: {} });
  cleanups.push(() => agentActions.close());
  expect(await agentActions.run("worker.ack_reminder", {
    request_id: "agent-1", args: validArgs, confirmed: true
  })).toMatchObject({ status: 403, body: { ok: false, code: "operator_only" } });

  // Against an older daemon that does not advertise ack_reminder in owner.lock,
  // the portal hides the one-click action and refuses direct requests without queueing.
  const startedAt = getCurrentProcessStartedAt() ?? AT;
  const releaseOldLock = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket }, () => "alive");
  try {
    const oldSnapshot = JSON.parse((await rawRequest(portal.port, {
      path: "/api/v1/snapshot", headers: { Host: portal.host, "X-Portal-Token": portal.token }
    })).body);
    expect(oldSnapshot.needs).toContainEqual(expect.objectContaining({
      id: "held_delivery:w-codex", kind: "held_delivery", actions: [],
      held_delivery: { room_id: roomId, token, command: `tt server steer w-codex "Run: tt ack ${token}"` }
    }));
    const oldDaemon = await post(portal, { request_id: "old-daemon-1", args: validArgs, confirmed: true });
    expect(oldDaemon.status).toBe(409);
    expect(JSON.parse(oldDaemon.body)).toMatchObject({ ok: false, code: "daemon_upgrade_required" });
    expect(store.pendingControlRequests()).toEqual([]);
  } finally {
    releaseOldLock();
  }

  // With a capable live server lock, mismatched room/token are refused and exact confirmed requests enqueue the fenced ack_reminder.
  const releaseLock = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: [...SERVER_CONTROL_CAPABILITIES]
  }, () => "alive");
  cleanups.push(() => releaseLock());

  const wrongRoom = await post(portal, { request_id: "wrong-room-1", args: { room_id: "other-room", worker_id: "w-codex", token }, confirmed: true });
  expect(wrongRoom.status).toBe(409);
  expect(JSON.parse(wrongRoom.body)).toMatchObject({ ok: false, code: "target_active" });

  const wrongTok = await post(portal, { request_id: "wrong-tok-1", args: { room_id: roomId, worker_id: "w-codex", token: "zzzz9999" }, confirmed: true });
  expect(wrongTok.status).toBe(409);
  expect(JSON.parse(wrongTok.body)).toMatchObject({ ok: false, code: "held_delivery_changed" });
  expect(store.pendingControlRequests()).toEqual([]);

  const liveSnapshot = JSON.parse((await rawRequest(portal.port, {
    path: "/api/v1/snapshot", headers: { Host: portal.host, "X-Portal-Token": portal.token }
  })).body);
  expect(liveSnapshot.needs).toContainEqual(expect.objectContaining({
    id: "held_delivery:w-codex", kind: "held_delivery", actions: ["worker.ack_reminder"],
    held_delivery: { room_id: roomId, token, command: `tt server steer w-codex "Run: tt ack ${token}"` }
  }));

  // If the daemon reports held_delivery_cleared at dispatch, the portal returns HTTP 409 held_delivery_cleared.
  const failCleared = setTimeout(() => {
    const [req] = store.pendingControlRequests();
    if (!req) return;
    store.claimControlRequest(req.request_id, AT);
    store.completeControlRequest(req.request_id, {
      state: "failed", outcome: "not_delivered", generation: 1, error: "held_delivery_cleared", finished_at: AT
    });
  }, 60);
  cleanups.push(() => clearTimeout(failCleared));
  const dispatchCleared = await post(portal, { request_id: "ack-dispatch-cleared", args: validArgs, confirmed: true });
  expect(dispatchCleared.status).toBe(409);
  expect(JSON.parse(dispatchCleared.body)).toMatchObject({ ok: false, code: "held_delivery_cleared" });

  // If a rolled-back older daemon fails the unknown ack_reminder kind, the portal returns HTTP 409 daemon_upgrade_required.
  const failOldKind = setTimeout(() => {
    const [req] = store.pendingControlRequests();
    if (!req) return;
    store.claimControlRequest(req.request_id, AT);
    store.completeControlRequest(req.request_id, {
      state: "failed", outcome: "unsupported", error: `unknown_kind:${req.kind}`, finished_at: AT
    });
  }, 60);
  cleanups.push(() => clearTimeout(failOldKind));
  const rolledBack = await post(portal, { request_id: "ack-rollback-old-kind", args: validArgs, confirmed: true });
  expect(rolledBack.status).toBe(409);
  expect(JSON.parse(rolledBack.body)).toMatchObject({ ok: false, code: "daemon_upgrade_required" });

  // Complete the queued ack_reminder request asynchronously as the daemon would, capturing the row before completion scrubs it.
  let capturedKind: string | null = null;
  let capturedSteerText: string | null = "not-checked";
  let capturedHeldToken: string | null = null;
  const finish = setTimeout(() => {
    const [req] = store.pendingControlRequests();
    if (!req) return;
    capturedKind = req.kind;
    capturedSteerText = req.steer_text;
    capturedHeldToken = req.held_delivery_token;
    store.claimControlRequest(req.request_id, AT);
    store.completeControlRequest(req.request_id, {
      state: "completed", outcome: "accepted", generation: 1, native_turn_id: "t-ack", finished_at: AT
    });
  }, 60);
  cleanups.push(() => clearTimeout(finish));

  const ok = await post(portal, { request_id: "ack-1", args: validArgs, confirmed: true });
  expect(ok.status).toBe(200);
  expect(JSON.parse(ok.body)).toMatchObject({
    ok: true, result: { room_id: roomId, worker_id: "w-codex", token, status: "accepted", generation: 1 }
  });
  expect(capturedKind).toBe("ack_reminder");
  expect(capturedSteerText).toBeNull();
  expect(capturedHeldToken).toBe(token);
  const rows = store.db.prepare("SELECT * FROM control_requests WHERE worker_id = 'w-codex' ORDER BY rowid DESC").all() as Array<Record<string, unknown>>;
  expect(rows[0]).toMatchObject({
    kind: "ack_reminder", worker_id: "w-codex", interrupt_first: 0, steer_text: null, held_delivery_token: null,
    authorized_generation: 1, authorized_desired_version: 1, authorized_room_id: roomId, authorized_is_operator: 1
  });

  // Once the delivery is acknowledged, a repeat request is refused with held_delivery_cleared.
  service.acknowledgeNativeDelivery({ agent_id: "codex:wk", token, harness_session_id: "harness:wk-1", host_id: HOST });
  const cleared = await post(portal, { request_id: "ack-2", args: validArgs, confirmed: true });
  expect(cleared.status).toBe(409);
  expect(JSON.parse(cleared.body)).toMatchObject({ ok: false, code: "held_delivery_cleared" });
});

test("G47-C: keeper.assign and keeper.unassign validate move_fence transactionally across pending/dispatching deliveries, A->B->A round-trips, target rebinding, and retry idempotency while staying backward-compatible", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const cwd = makeRoomDir("alpha");
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:member" });
  const roomId = room.room_id;

  const registrar = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => registrar.close());
  for (const alias of ["first", "second"]) {
    registrar.registerKeeper({
      alias,
      agent_id: `codex:${alias}`,
      endpoint: {
        transport: "codex_queue", address: alias, secret: null,
        harness_session_id: `harness:${alias}`, host_id: HOST, pid: 4242, process_started_at: AT
      }
    });
  }
  service.setRoomKeeper({ room_id: roomId, agent_id: "human:operator", alias: "first" });

  // Raise two blockers so keeper_deliveries has two status='pending' rows, then mark one as 'dispatching'.
  service.addBlocker({ room_id: roomId, agent_id: "claude:member", body: "Need decision one?" });
  service.addBlocker({ room_id: roomId, agent_id: "claude:member", body: "Need decision two?" });
  const db = openDatabase({ dataDir });
  cleanups.push(() => { db.close(); });
  const rows = db.prepare("SELECT event_seq, status FROM keeper_deliveries WHERE room_id = ? ORDER BY event_seq ASC")
    .all(roomId) as Array<{ event_seq: number; status: string }>;
  expect(rows).toHaveLength(2);
  expect(rows.every(r => r.status === "pending")).toBe(true);
  db.prepare("UPDATE keeper_deliveries SET status = 'dispatching' WHERE event_seq = ?").run(rows[0]!.event_seq);

  const portal = await startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  const getSnapshot = async () => {
    const res = await rawRequest(portal.port, {
      method: "GET", path: "/api/v1/snapshot",
      headers: { Host: portal.host, "X-Portal-Token": portal.token }
    });
    expect(res.status).toBe(200);
    return JSON.parse(res.body) as {
      keepers: Array<{ alias: string; inbox: string | null }>;
      rooms: Array<{
        id: string; keeper: string | null;
        keeper_move: {
          keeper_alias: string | null; keeper_inbox: string | null; revision: number | null;
          pending_deliveries: number; dispatching_deliveries: number; pending_digest: string;
        };
      }>;
    };
  };
  let seq = 0;
  const post = (name: string, args: unknown, requestId = `mv-${++seq}`) => rawRequest(portal.port, {
    method: "POST", path: `/api/v1/actions/${name}`,
    headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: requestId, args })
  });

  // 1. Snapshot exposes exact pending (1) vs dispatching (1) counts and move_fence inputs.
  const snap1 = await getSnapshot();
  const room1 = snap1.rooms.find(r => r.id === roomId)!;
  const secondInbox = snap1.keepers.find(k => k.alias === "second")!.inbox!;
  expect(room1.keeper_move.keeper_alias).toBe("first");
  expect(room1.keeper_move.pending_deliveries).toBe(1);
  expect(room1.keeper_move.dispatching_deliveries).toBe(1);
  expect(room1.keeper_move.revision).not.toBeNull();
  const fence1 = {
    v: 1 as const,
    current_inbox: room1.keeper_move.keeper_inbox,
    revision: room1.keeper_move.revision,
    pending_digest: room1.keeper_move.pending_digest
  };

  // 2. Malformed move_fence rejected with 400 invalid_input.
  expect((await post("keeper.assign", { room_id: roomId, alias: "second", move_fence: { ...fence1, v: 2 } })).status).toBe(400);

  // 3. Pending delivery set changes after preview -> 409 keeper_changed!
  service.addBlocker({ room_id: roomId, agent_id: "claude:member", body: "Need decision three?" });
  const stalePending = await post("keeper.assign", { room_id: roomId, alias: "second", inbox: secondInbox, move_fence: fence1 });
  expect(stalePending.status).toBe(409);
  expect(JSON.parse(stalePending.body)).toMatchObject({ ok: false, code: "keeper_changed" });
  expect(service.getRoomKeeper(roomId)?.alias).toBe("first");

  // 4. Refresh fence, then perform A -> B -> A round-trip: same current_inbox, bumped revision -> 409 keeper_changed!
  const snap2 = await getSnapshot();
  const room2 = snap2.rooms.find(r => r.id === roomId)!;
  expect(room2.keeper_move.pending_deliveries).toBe(2);
  expect(room2.keeper_move.dispatching_deliveries).toBe(1);
  const fence2 = {
    v: 1 as const,
    current_inbox: room2.keeper_move.keeper_inbox,
    revision: room2.keeper_move.revision,
    pending_digest: room2.keeper_move.pending_digest
  };
  service.setRoomKeeper({ room_id: roomId, agent_id: "human:operator", alias: "second" });
  service.setRoomKeeper({ room_id: roomId, agent_id: "human:operator", alias: "first" });
  const staleRoundTrip = await post("keeper.assign", { room_id: roomId, alias: "first", inbox: room2.keeper_move.keeper_inbox, move_fence: fence2 });
  expect(staleRoundTrip.status).toBe(409);
  expect(JSON.parse(staleRoundTrip.body)).toMatchObject({ ok: false, code: "keeper_changed" });

  // 5. Withdraw one blocker and add a fresh pending delivery, take fresh fence3, commit valid fenced move: fails ONLY status='pending', leaves 'dispatching' untouched!
  const openBlockers = service.listBlockers({ room_id: roomId });
  service.withdrawBlocker({ room_id: roomId, blocker_id: openBlockers[0]!.blocker_id, agent_id: "claude:member", reason: "Withdrawn" });
  service.addBlocker({ room_id: roomId, agent_id: "claude:member", body: "Need decision four?" });
  const snap3 = await getSnapshot();
  const room3 = snap3.rooms.find(r => r.id === roomId)!;
  expect(room3.keeper_move.pending_deliveries).toBe(2);
  expect(room3.keeper_move.dispatching_deliveries).toBe(1);
  const fence3 = {
    v: 1 as const,
    current_inbox: room3.keeper_move.keeper_inbox,
    revision: room3.keeper_move.revision,
    pending_digest: room3.keeper_move.pending_digest
  };
  // A fenced non-null keeper.assign omitting destination inbox is rejected (400 invalid_input) without moving the room.
  const missingInbox = await post("keeper.assign", { room_id: roomId, alias: "second", move_fence: fence3 });
  expect(missingInbox.status).toBe(400);
  expect(JSON.parse(missingInbox.body)).toMatchObject({ ok: false, code: "invalid_input" });
  expect(service.getRoomKeeper(roomId)?.alias).toBe("first");

  const moved = await post("keeper.assign", { room_id: roomId, alias: "second", inbox: secondInbox, move_fence: fence3 }, "req-same");
  expect(moved.status).toBe(200);
  expect(service.getRoomKeeper(roomId)?.alias).toBe("second");
  // Transport retry with the exact same request_id + args is idempotent; changed fence conflicts with 409.
  expect((await post("keeper.assign", { room_id: roomId, alias: "second", inbox: secondInbox, move_fence: fence3 }, "req-same")).status).toBe(200);
  expect((await post("keeper.assign", { room_id: roomId, alias: "second", inbox: secondInbox, move_fence: fence1 }, "req-same")).status).toBe(409);

  // Verify dispatching row remained 'dispatching' while the pending row became 'failed' with error 'keeper_changed'.
  const afterRows = db.prepare("SELECT event_seq, status, error FROM keeper_deliveries WHERE room_id = ? ORDER BY event_seq ASC")
    .all(roomId) as Array<{ event_seq: number; status: string; error: string | null }>;
  expect(afterRows[0]).toMatchObject({ status: "dispatching", error: null });
  expect(afterRows.at(-1)).toMatchObject({ status: "failed", error: "keeper_changed" });

  // 6. Older client omitting move_fence remains backward-compatible, and keeper.unassign also honors move_fence.
  const snap4 = await getSnapshot();
  const room4 = snap4.rooms.find(r => r.id === roomId)!;
  expect((await post("keeper.unassign", {
    room_id: roomId, alias: "second",
    move_fence: { v: 1, current_inbox: room4.keeper_move.keeper_inbox, revision: (room4.keeper_move.revision ?? 0) - 1, pending_digest: room4.keeper_move.pending_digest }
  })).status).toBe(409);
  expect((await post("keeper.unassign", {
    room_id: roomId, alias: "second",
    move_fence: { v: 1, current_inbox: room4.keeper_move.keeper_inbox, revision: room4.keeper_move.revision, pending_digest: room4.keeper_move.pending_digest }
  })).status).toBe(200);
  expect(service.getRoomKeeper(roomId)).toBeNull();
  // Backward-compatible call without move_fence still works.
  expect((await post("keeper.assign", { room_id: roomId, alias: "first" })).status).toBe(200);
  expect(service.getRoomKeeper(roomId)?.alias).toBe("first");
});

test("models.batch_preview and models.batch_status skip synchronous syncNow and models.batch_apply responds before deferred SSE sync", async () => {
  const { dataDir, root } = makeFixture();
  const roomDir = path.join(root, "room-batch");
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
    worker_id: "w-batch-1", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, "human:operator", AT);
  store.recordGeneration({
    worker_id: "w-batch-1", generation: 1, pid: process.pid, pgid: process.pid,
    process_started_at: startedAt, session_id: "sess-batch-1", state: "idle", started_at: AT
  });
  store.updateGeneration("w-batch-1", 1, { thread_model: "m1", thread_model_source: "observed" });
  store.updateWorkerModelCatalog("w-batch-1", {
    models: [
      { id: "m1", label: "M1", applies_live: true },
      { id: "m2", label: "M2", applies_live: true }
    ],
    default_model: "m1",
    capabilities: { timing: "when_idle", refresh_mode: "live", effort: "unsupported", reset: "native" },
    fetched_at: AT
  });
  service.joinPath({
    agent_id: "claude:w-batch-1",
    context_path: roomDir,
    process_metadata: {
      host_id: HOST, pid: process.pid, process_started_at: startedAt,
      harness_host_id: HOST, harness_pid: process.pid, harness_process_started_at: startedAt,
      session_kind: "harness_cli", display_name: "w-batch-1", harness_name: "claude",
      harness_session_id: "harness:sess-batch-1"
    }
  });

  const portal = await startServer(dataDir, {
    theme: resolveBuiltinThemeByName("orrery"),
    streamOptions: { eventPollMs: 60_000, modelPollMs: 60_000 }
  });
  const headers = { Host: portal.host, "X-Portal-Token": portal.token, "X-Portal-Theme": "orrery" };
  const snapRes = await rawRequest(portal.port, { path: "/api/v1/snapshot", headers });
  const snap = JSON.parse(snapRes.body) as { rev: number; launch: string; workers: Array<{ id: string; model?: { fence?: string } }> };
  const fence = snap.workers.find(w => w.id === "w-batch-1")!.model!.fence!;

  const sse = await connectSse(portal.port, portal.token, `?after=${snap.rev}&launch=${snap.launch}`);
  cleanups.push(() => sse.close());

  const order: string[] = [];
  const origSyncNow = portal.stream.syncNow.bind(portal.stream);
  const syncSpy = vi.spyOn(portal.stream, "syncNow").mockImplementation(() => {
    order.push("syncNow");
    origSyncNow();
  });

  const post = (action: string, request_id: string, args: unknown) => rawRequest(portal.port, {
    method: "POST",
    path: `/api/v1/actions/${action}`,
    headers: { ...headers, "Content-Type": "application/json", Origin: portal.url },
    body: JSON.stringify({ request_id, args })
  });

  // 1. Read-only models.batch_preview never invokes syncNow.
  const prevRes = await post("models.batch_preview", "bp-1", {
    items: [{ worker_id: "w-batch-1", edit: { model: "m2", expected: { worker_id: "w-batch-1", fence, room_id: room.room_id } } }]
  });
  expect(prevRes.status).toBe(200);
  const prevBody = JSON.parse(prevRes.body) as { ok: boolean; result: { items: Array<{ confirmation: string; status: string }> } };
  expect(prevBody.result.items[0]).toMatchObject({ status: "ready" });
  expect(syncSpy).not.toHaveBeenCalled();

  // 2. models.batch_apply returns HTTP 200 BEFORE deferred syncNow runs, then pushes settings_batches SSE right after.
  const applyRes = await post("models.batch_apply", "ba-1", {
    items: [{
      worker_id: "w-batch-1",
      confirmation: prevBody.result.items[0]!.confirmation,
      edit: { model: "m2", expected: { worker_id: "w-batch-1", fence, room_id: room.room_id } }
    }],
    confirmed_restart_workers: []
  });
  order.push("http_reply");
  expect(applyRes.status).toBe(200);
  expect(order[0]).toBe("http_reply");

  const sseEvents = await sse.waitFor(seen => seen.some(e => e.kind === "settings_batches"));
  expect(order).toEqual(["http_reply", "syncNow"]);
  expect(sseEvents.find(e => e.kind === "settings_batches")!.payload).toEqual(
    expect.arrayContaining([expect.objectContaining({ operation_id: "ba-1" })])
  );

  // 3. models.batch_status does not invoke syncNow.
  syncSpy.mockClear();
  const statusRes = await post("models.batch_status", "bs-1", { operation_id: "ba-1" });
  expect(statusRes.status).toBe(200);
  expect(syncSpy).not.toHaveBeenCalled();
});

test("portal shutdown from Orrery requires confirmation, survives a new portal and cancels without replay", async () => {
  const { service, dataDir, makeRoomDir } = makeFixture();
  const { room_id } = service.joinPath({ context_path: makeRoomDir("room-stop"), agent_id: "claude:fixture" });
  const start = () => startServer(dataDir, { theme: resolveBuiltinThemeByName("orrery") });
  const post = async (portal: PortalServerHandle, name: string, args = {}, confirmed = false) => {
    const reply = await rawRequest(portal.port, {
      method: "POST", path: "/api/v1/actions/" + name,
      headers: { Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: "req." + Math.random(), args: { room_id, ...args }, ...(confirmed ? { confirmed } : {}) })
    });
    return { status: reply.status, ...JSON.parse(reply.body) };
  };
  const first = await start();
  const preview = await post(first, "room.down.preview");
  expect(preview).toMatchObject({ status: 200, ok: true });
  const { confirmation } = preview.result;
  expect(await post(first, "room.down", { confirmation })).toMatchObject({ status: 409, code: "confirmation_required" });
  const started = await post(first, "room.down", { confirmation }, true);
  expect(started).toMatchObject({ status: 200, result: { phase: "closing" } });
  const { attempt } = started.result;
  await first.close();
  const next = await start();
  const snapshot = await rawRequest(next.port, { path: "/api/v1/snapshot",
    headers: { Host: next.host, "X-Portal-Token": next.token } });
  expect(JSON.parse(snapshot.body).rooms).toContainEqual(expect.objectContaining({
    id: room_id, shutdown: expect.objectContaining({ phase: "closing", attempt })
  }));
  expect(await post(next, "room.down", { confirmation }, true)).toMatchObject({ status: 409 });
  expect(await post(next, "room.down.cancel", { attempt }, true)).toMatchObject({ status: 200, result: { phase: "cancelled" } });
  expect(service.getRoomDown(room_id)?.phase).toBe("cancelled");
});
