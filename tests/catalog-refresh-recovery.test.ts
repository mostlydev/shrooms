import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CATALOG_REFRESH_INTERVAL_MS,
  CATALOG_REFRESH_JITTER_MS,
  CATALOG_RETRY_BASE_MS,
  CATALOG_RETRY_JITTER_MS,
  MAX_CONCURRENT_CATALOG_REFRESHES,
  MAX_CONCURRENT_SCHEDULED_CATALOG_REFRESHES,
  Server,
} from "../src/server/daemon.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import {
  CatalogFailure,
  type HarnessAdapter,
  type WorkerEvent,
  type WorkerHandle,
  type WorkerModelCatalog,
} from "../src/server/adapter.js";
import { capabilitiesFor } from "../src/server/adapters/catalog.js";
import { requestCatalogRefresh } from "../src/server/worker-model.js";
import { readServerWorkers } from "../src/server/snapshot.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeCatalog(fetchedAt: string, id = "gpt-5.4"): WorkerModelCatalog {
  return {
    fetched_at: fetchedAt,
    default_model: id,
    capabilities: capabilitiesFor("codex"),
    refresh_status: "fresh",
    refresh_error: null,
    models: [{ id, label: "GPT-5.4", is_default: true, efforts: ["medium", "high"], default_effort: "medium" }],
  };
}

describe("daemon catalog refresh isolation and coalesced idle recovery", () => {
  it("caps concurrent scheduled refreshes across 18 expired idle workers and prioritizes explicit refresh within global cap", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shrooms-cat-herd-"));
    tempDirs.push(dir);
    const store = new ServerStore(serverDatabasePath(dir));
    let clockMs = Date.parse("2026-06-01T12:00:00.000Z");

    let activeRefreshes = 0;
    let peakActive = 0;
    let totalRefreshes = 0;
    const resolvers = new Map<string, () => void>();
    let nextPid = 50000;

    const adapter: HarnessAdapter = {
      harness: "codex",
      capabilities: () => ({ resume: true, prompt: true, steer: true, interrupt: true, approvals: true }),
      async start(spec, generation, onSpawn) {
        const wid = spec.worker_id;
        const pid = ++nextPid;
        const startedAt = "2026-06-01T11:00:00.000Z";
        onSpawn({ pid, processStartedAt: startedAt, pgid: pid });
        let emitFn: (e: WorkerEvent) => void = () => {};
        let pub = 1;
        const handle: WorkerHandle = {
          generation,
          pid,
          processStartedAt: startedAt,
          pgid: pid,
          sessionId: () => `sess-${wid}`,
          onEvent(listener) {
            emitFn = listener;
            return () => {};
          },
          async probe() { return "alive"; },
          async submit() { return { outcome: "delivered" } as never; },
          async interrupt() { return { outcome: "idle" } as never; },
          async answerApproval() {},
          async stop() {},
          catalogRevision() { return pub; },
          async refreshModelCatalog() {
            totalRefreshes++;
            activeRefreshes++;
            peakActive = Math.max(peakActive, activeRefreshes);
            await new Promise<void>((resolve) => {
              resolvers.set(wid, () => {
                resolvers.delete(wid);
                resolve();
              });
            });
            activeRefreshes--;
            const fresh = makeCatalog(new Date(clockMs).toISOString());
            pub++;
            emitFn({ type: "model", catalog: fresh });
            return fresh;
          },
        };
        return handle;
      },
    };

    const daemon = new Server({
      store,
      adapters: { codex: adapter },
      processLiveness: () => "alive",
      now: () => new Date(clockMs),
    });

    daemon.reconcileStartup();
    for (let i = 1; i <= 18; i++) {
      const wid = `codex-${String(i).padStart(2, "0")}`;
      store.addWorker(
        { worker_id: wid, harness: "codex", cwd: dir, env: [], permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" } },
        "operator",
        new Date(clockMs).toISOString(),
      );
    }

    // Start all 18 workers (advancing fake clock past start stagger so all 18 have live generations).
    for (let step = 0; step < 25; step++) {
      await daemon.tick();
      if (readServerWorkers(store.db).every((w) => w.generation !== null)) break;
      clockMs += 30_000;
    }
    expect(readServerWorkers(store.db).every((w) => w.generation !== null)).toBe(true);
    // Seed expired fresh catalogs on all 18 workers simultaneously (simulating 15m after clustered boot).
    const staleTime = new Date(clockMs - CATALOG_REFRESH_INTERVAL_MS - CATALOG_REFRESH_JITTER_MS - 5_000).toISOString();
    for (let i = 1; i <= 18; i++) {
      const wid = `codex-${String(i).padStart(2, "0")}`;
      store.updateGeneration(wid, 1, { session_id: `sess-${wid}`, state: "idle" });
      store.updateWorkerModelCatalog(wid, makeCatalog(staleTime));
    }

    // One tick with all 18 expired: only MAX_CONCURRENT_SCHEDULED_CATALOG_REFRESHES (1) may start.
    await daemon.tick();
    expect(activeRefreshes).toBe(MAX_CONCURRENT_SCHEDULED_CATALOG_REFRESHES);
    expect(peakActive).toBe(MAX_CONCURRENT_SCHEDULED_CATALOG_REFRESHES);

    // Trigger an explicit operator Refresh on another worker while the 1 scheduled refresh is in flight.
    const secondWorker = readServerWorkers(store.db).find((w) => !resolvers.has(w.worker_id))!;
    requestCatalogRefresh(store, secondWorker.worker_id, secondWorker.model.fence!);
    await daemon.tick();
    expect(activeRefreshes).toBe(MAX_CONCURRENT_CATALOG_REFRESHES);
    expect(peakActive).toBe(MAX_CONCURRENT_CATALOG_REFRESHES);

    // Repeated ticks while both slots are busy do not launch any 3rd refresh.
    await daemon.tick();
    await daemon.tick();
    expect(peakActive).toBe(MAX_CONCURRENT_CATALOG_REFRESHES);

    // Drain all remaining expired workers across ticks.
    for (let step = 0; step < 30 && totalRefreshes < 18; step++) {
      for (const resolve of [...resolvers.values()]) resolve();
      await new Promise((r) => setTimeout(r, 5));
      await daemon.tick();
    }
    for (const resolve of [...resolvers.values()]) resolve();
    await new Promise((r) => setTimeout(r, 5));

    expect(totalRefreshes).toBe(18);
    expect(peakActive).toBeLessThanOrEqual(MAX_CONCURRENT_CATALOG_REFRESHES);
    await daemon.shutdown();
    store.close();
  });

  it("isolates account/read:timeout to one worker, backs off & recovers when idle, and keeps account/read:auth fenced", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shrooms-cat-backoff-"));
    tempDirs.push(dir);
    const store = new ServerStore(serverDatabasePath(dir));
    let clockMs = Date.parse("2026-06-01T12:00:00.000Z");

    const modeByWorker = new Map<string, "ok" | "timeout" | "auth">([
      ["w-timeout", "timeout"],
      ["w-healthy", "ok"],
      ["w-auth", "auth"],
    ]);
    const attempts = new Map<string, number>([
      ["w-timeout", 0],
      ["w-healthy", 0],
      ["w-auth", 0],
    ]);
    let nextPid = 60000;

    const adapter: HarnessAdapter = {
      harness: "codex",
      capabilities: () => ({ resume: true, prompt: true, steer: true, interrupt: true, approvals: true }),
      async start(spec, generation, onSpawn) {
        const wid = spec.worker_id;
        const pid = ++nextPid;
        const startedAt = "2026-06-01T11:00:00.000Z";
        onSpawn({ pid, processStartedAt: startedAt, pgid: pid });
        let emitFn: (e: WorkerEvent) => void = () => {};
        let pub = 1;
        return {
          generation,
          pid,
          processStartedAt: startedAt,
          pgid: pid,
          sessionId: () => `sess-${wid}`,
          onEvent(listener) {
            emitFn = listener;
            return () => {};
          },
          async probe() { return "alive"; },
          async submit() { return { outcome: "delivered" } as never; },
          async interrupt() { return { outcome: "idle" } as never; },
          async answerApproval() {},
          async stop() {},
          catalogRevision() { return pub; },
          async refreshModelCatalog() {
            attempts.set(wid, (attempts.get(wid) ?? 0) + 1);
            const mode = modeByWorker.get(wid) ?? "ok";
            if (mode === "timeout") throw new CatalogFailure("account/read:timeout");
            if (mode === "auth") throw new CatalogFailure("account/read:auth");
            const fresh = makeCatalog(new Date(clockMs).toISOString());
            pub++;
            emitFn({ type: "model", catalog: fresh });
            return fresh;
          },
        };
      },
    };

    const daemon = new Server({
      store,
      adapters: { codex: adapter },
      processLiveness: () => "alive",
      now: () => new Date(clockMs),
    });

    daemon.reconcileStartup();
    for (const wid of ["w-timeout", "w-healthy", "w-auth"]) {
      store.addWorker(
        { worker_id: wid, harness: "codex", cwd: dir, env: [], permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" } },
        "operator",
        new Date(clockMs).toISOString(),
      );
    }
    for (let step = 0; step < 10; step++) {
      await daemon.tick();
      if (readServerWorkers(store.db).every((w) => w.generation !== null)) break;
      clockMs += 30_000;
    }
    expect(readServerWorkers(store.db).every((w) => w.generation !== null)).toBe(true);
    const staleTime = new Date(clockMs - CATALOG_REFRESH_INTERVAL_MS - CATALOG_REFRESH_JITTER_MS - 5_000).toISOString();
    for (const wid of ["w-timeout", "w-healthy", "w-auth"]) {
      store.updateGeneration(wid, 1, { session_id: `sess-${wid}`, state: "idle" });
      store.updateWorkerModelCatalog(wid, makeCatalog(staleTime));
    }

    // Run ticks so all 3 serialized scheduled refreshes execute once.
    for (let i = 0; i < 4; i++) {
      await daemon.tick();
      await new Promise((r) => setTimeout(r, 10));
    }

    const byId = () => new Map(readServerWorkers(store.db).map((w) => [w.worker_id, w]));
    expect(byId().get("w-healthy")!.model.catalog?.refresh_status).toBe("fresh");
    expect(byId().get("w-timeout")!.model.catalog?.refresh_status).toBe("failed");
    expect(byId().get("w-timeout")!.model.catalog?.refresh_error).toContain("account/read:timeout");
    expect(byId().get("w-auth")!.model.catalog?.refresh_status).toBe("failed");
    expect(attempts.get("w-timeout")).toBe(1);
    expect(attempts.get("w-auth")).toBe(1);

    // Before backoff elapses (+10s), idle ticks do NOT retry w-timeout or w-auth.
    clockMs += 10_000;
    await daemon.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(attempts.get("w-timeout")).toBe(1);
    expect(attempts.get("w-auth")).toBe(1);

    // After first transient backoff (30s + jitter), w-timeout retries and recovers to "fresh".
    // w-auth remains fenced (no tight retry loop for account/read:auth).
    modeByWorker.set("w-timeout", "ok");
    clockMs += CATALOG_RETRY_BASE_MS + CATALOG_RETRY_JITTER_MS;
    await daemon.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(attempts.get("w-timeout")).toBe(2);
    expect(byId().get("w-timeout")!.model.catalog?.refresh_status).toBe("fresh");
    expect(attempts.get("w-auth")).toBe(1);
    await daemon.shutdown();
    store.close();
  });

  it("ignores a stale timeout rejection after a newer fresh catalog publishes on the same handle", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shrooms-cat-stale-timeout-"));
    tempDirs.push(dir);
    const store = new ServerStore(path.join(dir, "server.sqlite"));
    let clockMs = Date.parse("2026-06-01T12:00:00.000Z");
    let attempts = 0;
    let emitFn: (e: WorkerEvent) => void = () => {};
    let pub = 1;
    let rejectFirst!: (err: Error) => void;

    const adapter: HarnessAdapter = {
      harness: "codex",
      capabilities: () => ({ resume: true, prompt: true, steer: true, interrupt: true, approvals: true }),
      async start(spec, generation, onSpawn) {
        const startedAt = "2026-06-01T11:00:00.000Z";
        onSpawn({ pid: 41001, processStartedAt: startedAt, pgid: 41001 });
        return {
          generation,
          pid: 41001,
          processStartedAt: startedAt,
          pgid: 41001,
          sessionId: () => `sess-${spec.worker_id}`,
          onEvent(listener) {
            emitFn = listener;
            return () => {};
          },
          async probe() { return "alive"; },
          async submit() { return { outcome: "delivered" } as never; },
          async interrupt() { return { outcome: "idle" } as never; },
          async answerApproval() {},
          async stop() {},
          catalogRevision() { return pub; },
          async refreshModelCatalog() {
            attempts++;
            if (attempts === 1) {
              return await new Promise<WorkerModelCatalog>((_resolve, reject) => {
                rejectFirst = reject;
              });
            }
            const fresh = makeCatalog(new Date(clockMs).toISOString());
            pub++;
            emitFn({ type: "model", catalog: fresh });
            return fresh;
          },
        };
      },
    };

    const daemon = new Server({
      store,
      adapters: { codex: adapter },
      processLiveness: () => "alive",
      now: () => new Date(clockMs),
    });

    daemon.reconcileStartup();
    store.addWorker(
      { worker_id: "w-race", harness: "codex", cwd: dir, env: [], permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" } },
      "operator",
      new Date(clockMs).toISOString(),
    );
    await daemon.tick();
    expect(readServerWorkers(store.db)[0]!.generation).not.toBeNull();

    const staleTime = new Date(clockMs - CATALOG_REFRESH_INTERVAL_MS - CATALOG_REFRESH_JITTER_MS - 5_000).toISOString();
    store.updateGeneration("w-race", 1, { session_id: "sess-w-race", state: "idle" });
    store.updateWorkerModelCatalog("w-race", makeCatalog(staleTime));

    // Start scheduled refresh #1 (stays in flight).
    await daemon.tick();
    expect(attempts).toBe(1);

    // Before #1 settles, a newer fresh catalog publishes on the same handle.
    const freshTime = new Date(clockMs).toISOString();
    pub++;
    emitFn({ type: "model", catalog: makeCatalog(freshTime) });
    expect(readServerWorkers(store.db)[0]!.model.catalog?.refresh_status).toBe("fresh");

    // Now the stale #1 request rejects with a real timeout (not CatalogFailure("superseded")).
    rejectFirst(new CatalogFailure("account/read:timeout"));
    await new Promise((r) => setTimeout(r, 10));

    // Saved catalog stays fresh, and scheduling state is NOT overwritten with short failure backoff.
    const afterReject = readServerWorkers(store.db)[0]!.model.catalog;
    expect(afterReject?.refresh_status).toBe("fresh");
    expect(afterReject?.refresh_error).toBeNull();

    // At +60s (past transient backoff), no second RPC fires; normal 15m cadence is preserved.
    clockMs += 60_000;
    await daemon.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(attempts).toBe(1);

    // Once the full 15m + jitter interval elapses from freshTime, the next scheduled refresh runs.
    clockMs += CATALOG_REFRESH_INTERVAL_MS + CATALOG_REFRESH_JITTER_MS;
    await daemon.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(attempts).toBe(2);
    expect(readServerWorkers(store.db)[0]!.model.catalog?.refresh_status).toBe("fresh");

    await daemon.shutdown();
    store.close();
  });
});
