import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import type { DerivedIdentity } from "../src/identity.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { PORTAL_ACTIONS, PortalActions } from "../src/portal/actions.js";
import { eventMatchesAllowedData, filterPortalSnapshot } from "../src/portal/stream.js";
import type { HarnessAdapter, WorkerEvent, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { acquireOwnerLock, Server } from "../src/server/daemon.js";
import { previewModels, type ModelEnvironment } from "../src/server/model-plan.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import {
  admitSettingsBatch,
  batchReader,
  claimRoleItem,
  previewModelBatch,
  recentSettingsBatches,
  recordRoleResult,
  settingsBatchStatus,
  type BatchModelEdit
} from "../src/server/settings-batch.js";
import { readServerSnapshot } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { TalkingStickService } from "../src/service.js";

const OPERATOR = "human:operator";
const AT = "2026-12-15T12:00:00.000Z";
const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function codexSpec(workerId: string, cwd: string): WorkerSpec {
  return { worker_id: workerId, harness: "codex", cwd,
    permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: [] };
}

function addWorker(store: ServerStore, id: string, cwd: string, state: "idle" | "busy" = "idle") {
  store.addWorker(codexSpec(id, cwd), OPERATOR, AT);
  store.recordGeneration({ worker_id: id, generation: 1, pid: 20, pgid: 20, process_started_at: AT,
    session_id: "session-" + id, state, started_at: AT });
  store.updateGeneration(id, 1, { thread_model: "one", thread_model_source: "observed", thread_effort: "fast" });
  store.updateWorkerModelCatalog(id, { models: [
    { id: "one", label: "one", efforts: ["deep", "fast"], default_effort: "fast" },
    { id: "two", label: "two", efforts: ["fast"] }
  ], default_model: "one", fetched_at: AT });
}

function fleet(count: number, options: { busy?: (i: number) => boolean } = {}) {
  const dir = tempDir("tt-settings-batch-");
  const store = new ServerStore(path.join(dir, "server.sqlite"));
  cleanups.push(() => store.close());
  const ids = Array.from({ length: count }, (_, i) => "w" + String(i).padStart(2, "0"));
  ids.forEach((id, i) => addWorker(store, id, dir, options.busy?.(i) ? "busy" : "idle"));
  // Every worker sits in room a; the first two also sit in room b, so they show as two rows each.
  const env: ModelEnvironment = { available: true, blocked: () => null, members: ids.flatMap((id, i) => [
    { room: "a", id: "codex:" + id, harness: "codex", session: "session-" + id, keeper: false },
    ...(i < 2 ? [{ room: "b", id: "codex:" + id, harness: "codex", session: "session-" + id, keeper: false }] : [])
  ]) };
  return { dir, store, ids, env };
}

function fence(store: ServerStore, env: ModelEnvironment, id: string): string {
  return previewModels(store, env, { worker: id }).targets[0]!.snapshot!.fence!;
}

function row(store: ServerStore, env: ModelEnvironment, id: string, room: string, model = "two"): { worker_id: string; edit: BatchModelEdit } {
  return { worker_id: id, edit: { model, expected: { worker_id: id, fence: fence(store, env, id), room_id: room } } };
}

/** The rows a Settings grid would show: one per membership. */
function gridRows(store: ServerStore, env: ModelEnvironment, ids: readonly string[]) {
  return ids.flatMap((id, i) => [row(store, env, id, "a"), ...(i < 2 ? [row(store, env, id, "b")] : [])]);
}

function applyRows(preview: ReturnType<typeof previewModelBatch>, rows: ReturnType<typeof gridRows>) {
  const confirmations = new Map(preview.items.map(item => [item.worker_id, item.confirmation]));
  return rows.filter(r => confirmations.get(r.worker_id))
    .map(r => ({ ...r, confirmation: confirmations.get(r.worker_id)! }));
}

describe("durable settings batches", () => {
  it("treats busy and idle as scheduling state: a preview taken while busy admits once the worker is idle", () => {
    const { store, env } = fleet(1, { busy: () => true });
    const rows = [row(store, env, "w00", "a")];
    const busyPreview = previewModelBatch(store, env, rows);
    expect(busyPreview.items[0]).toMatchObject({ status: "ready", state: "busy" });
    store.updateGeneration("w00", 1, { state: "idle" });
    const idlePreview = previewModelBatch(store, env, rows);
    expect(idlePreview.items[0]!.confirmation).toBe(busyPreview.items[0]!.confirmation);
    admitSettingsBatch(store, () => env, { items: applyRows(busyPreview, rows) }, "op-busy", OPERATOR, AT);
    expect(settingsBatchStatus(store, "op-busy", AT).items.map(i => i.status)).toEqual(["queued"]);
    expect(store.worker("w00")!.model_revision).toBe(1);
    store.updateGeneration("w00", 1, { state: "busy" });
    expect(settingsBatchStatus(store, "op-busy", AT).items[0]).toMatchObject({ status: "waiting_busy", worker_state: "busy" });
    // A real state change still voids consent.
    store.updateGeneration("w00", 1, { state: "starting" as never });
    expect(previewModelBatch(store, env, rows).items[0]!.confirmation).not.toBe(busyPreview.items[0]!.confirmation);
  });

  it("applies 52 grid rows to 50 workers with one census, coalesces shared memberships and isolates drift", () => {
    const { store, env, ids } = fleet(50, { busy: i => i % 3 === 0 });
    const rows = gridRows(store, env, ids);
    expect(rows).toHaveLength(52);
    const census = vi.spyOn(store, "workers");
    const preview = previewModelBatch(store, env, rows);
    expect(census).toHaveBeenCalledTimes(1);
    expect(preview.items).toHaveLength(50);
    expect(preview.items.every(item => item.status === "ready")).toBe(true);
    expect(preview.items.find(item => item.worker_id === "w00")).toMatchObject({ rows: 2, rooms: ["a", "b"] });

    // Two workers drift after preview: one is held, one leaves room b.
    store.hold("w05", "protocol_error", AT);
    const drifted: ModelEnvironment = { ...env, members: env.members.filter(m => !(m.id === "codex:w01" && m.room === "b")) };
    expect(previewModelBatch(store, drifted, rows).items.find(i => i.worker_id === "w01"))
      .toMatchObject({ status: "drifted", reason: expect.stringMatching(/membership changed/) });
    census.mockClear();
    admitSettingsBatch(store, () => drifted, { items: applyRows(preview, rows) }, "op-52", OPERATOR, AT);
    expect(census).toHaveBeenCalledTimes(1);
    const status = settingsBatchStatus(store, "op-52", AT);
    expect(status.counts.total).toBe(50);
    expect(status.counts.queued + status.counts.waiting_busy).toBe(48);
    expect(status.counts.waiting_busy).toBeGreaterThan(0);
    expect(status.items.find(i => i.worker_id === "w01")).toMatchObject({ status: "drifted" });
    expect(status.items.find(i => i.worker_id === "w05")).toMatchObject({ status: "blocked" });
    expect(status.status).toBe("active");
    // One write per admitted worker; drifted targets stay untouched.
    expect(store.workers().filter(w => w.model_revision === 1)).toHaveLength(48);
    expect(store.worker("w01")!.model_revision).toBe(0);
    expect(store.worker("w05")!.model_revision).toBe(0);
  });

  it("blocks only the worker whose rows disagree", () => {
    const { store, env } = fleet(2);
    const rows = [row(store, env, "w00", "a"), row(store, env, "w00", "b", "one"), row(store, env, "w01", "a")];
    rows[1] = { worker_id: "w00", edit: { model: "one", effort: "deep", expected: rows[1]!.edit.expected } };
    const preview = previewModelBatch(store, env, rows);
    expect(preview.items.map(i => [i.worker_id, i.status])).toEqual([["w00", "conflict"], ["w01", "ready"]]);
    const apply = [...rows.map(r => ({ ...r, confirmation: "f".repeat(64) })).slice(0, 2),
      { ...rows[2]!, confirmation: preview.items[1]!.confirmation! }];
    admitSettingsBatch(store, () => env, { items: apply }, "op-conflict", OPERATOR, AT);
    const status = settingsBatchStatus(store, "op-conflict", AT);
    expect(status.items.map(i => [i.worker_id, i.status])).toEqual([["w00", "conflict"], ["w01", "queued"]]);
    expect(store.worker("w00")!.model_revision).toBe(0);
  });

  it("reconciles a resent operation before reading any target and never writes twice", () => {
    const { store, env } = fleet(2);
    const rows = [row(store, env, "w00", "a"), row(store, env, "w01", "a")];
    const items = applyRows(previewModelBatch(store, env, rows), rows);
    const first = admitSettingsBatch(store, () => env, { items }, "op-1", OPERATOR, AT);
    expect(first.replay).toBe(false);
    const census = vi.spyOn(store, "workers");
    const env2 = vi.fn(() => env);
    expect(admitSettingsBatch(store, env2, { items: [...items].reverse().reverse() }, "op-1", OPERATOR, AT).replay).toBe(true);
    expect(census).not.toHaveBeenCalled();
    expect(env2).not.toHaveBeenCalled();
    expect(() => admitSettingsBatch(store, () => env, { items: items.slice(0, 1) }, "op-1", OPERATOR, AT))
      .toThrow(expect.objectContaining({ code: "request_id_conflict" }));
    // A second click under a new id finds the same confirmations already admitted.
    admitSettingsBatch(store, () => env, { items }, "op-2", OPERATOR, AT);
    expect(store.worker("w00")!.model_revision).toBe(1);
    expect(store.worker("w01")!.model_revision).toBe(1);
    expect(settingsBatchStatus(store, "op-2", AT).items.map(i => i.status)).toEqual(["queued", "queued"]);
    // Reusing an admitted confirmation for a crossed worker or altered edit MUST fail as drifted with zero writes!
    const crossed = [{ worker_id: "w01", confirmation: items[0]!.confirmation, edit: items[1]!.edit }];
    admitSettingsBatch(store, () => env, { items: crossed }, "op-crossed", OPERATOR, AT);
    expect(settingsBatchStatus(store, "op-crossed", AT).items[0]).toMatchObject({ worker_id: "w01", status: "drifted" });
    const altered = [{ worker_id: "w00", confirmation: items[0]!.confirmation, edit: { ...items[0]!.edit, model: "one" } }];
    admitSettingsBatch(store, () => env, { items: altered }, "op-altered", OPERATOR, AT);
    expect(settingsBatchStatus(store, "op-altered", AT).items[0]).toMatchObject({ worker_id: "w00", status: "drifted" });
    expect(store.worker("w00")!.model_revision).toBe(1);
    expect(store.worker("w01")!.model_revision).toBe(1);

    // If w00 finishes applied and a LATER change overwrites its worker record, a duplicate click under a new op id
    // with the exact original confirmation + worker + edit preserves the recorded "applied" outcome (NOT superseded)!
    const w00Change = JSON.parse(store.worker("w00")!.model_change_json!);
    store.updateWorkerModelChange("w00", { ...w00Change, status: "applied", updated_at: "2026-12-15T12:01:00.000Z" });
    store.updateWorkerModelChange("w00", { ...w00Change, request_id: "newer-change-after-applied", status: "queued", updated_at: "2026-12-15T12:02:00.000Z" });
    admitSettingsBatch(store, () => env, { items: [items[0]!] }, "op-dup-after-move", OPERATOR, "2026-12-15T12:03:00.000Z");
    expect(settingsBatchStatus(store, "op-dup-after-move", "2026-12-15T12:03:00.000Z").items[0])
      .toMatchObject({ worker_id: "w00", status: "applied" });
  });

  it("projects progress from each worker's change and stores lasting outcomes", () => {
    const { store, env } = fleet(3);
    const rows = [row(store, env, "w00", "a"), row(store, env, "w01", "a"), row(store, env, "w02", "a")];
    admitSettingsBatch(store, () => env, { items: applyRows(previewModelBatch(store, env, rows), rows) }, "op-p", OPERATOR, AT);
    const set = (id: string, patch: Record<string, unknown>) => {
      const change = JSON.parse(store.worker(id)!.model_change_json!);
      store.db.prepare("UPDATE workers SET model_change_json = ? WHERE worker_id = ?").run(JSON.stringify({ ...change, ...patch }), id);
    };
    set("w00", { status: "applied" });
    set("w01", { status: "failed", error: "Model plan expired before dispatch. Preview again." });
    set("w02", { request_id: "9".repeat(64) });
    const later = "2026-12-15T12:05:00.000Z";
    const status = settingsBatchStatus(store, "op-p", later);
    expect(status.items.map(i => i.status)).toEqual(["applied", "failed", "superseded"]);
    expect(status.items[1]!.error).toMatch(/expired/);
    expect(status).toMatchObject({ status: "complete", updated_at: later, counts: { applied: 1, failed: 1, superseded: 1 } });
    // Stored: a later replacement of the change does not rewrite a finished outcome.
    set("w00", { request_id: "8".repeat(64) });
    expect(settingsBatchStatus(store, "op-p", later).items[0]!.status).toBe("applied");
    expect(() => settingsBatchStatus(store, "missing", later)).toThrow(expect.objectContaining({ code: "operation_not_found" }));
  });

  it("requires restart consent to name exactly the targets that restart, which today is none", () => {
    const { store, env } = fleet(1);
    const rows = [row(store, env, "w00", "a")];
    const items = applyRows(previewModelBatch(store, env, rows), rows);
    expect(() => admitSettingsBatch(store, () => env, { items, confirmed_restart_workers: ["w00"] }, "op-r", OPERATOR, AT))
      .toThrow(/Restart consent/);
    expect(store.worker("w00")!.model_revision).toBe(0);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM settings_batches").get()).toEqual({ n: 0 });
  });

  it("reserves each role room once via queued->applying CAS, reports dispatched-unrecorded as uncertain and never-reached as failed without replay", () => {
    const { store } = fleet(0);
    const roles = [
      { room_id: "a", expected_version: 1, changes: [] },
      { room_id: "b", expected_version: 2, changes: [] },
      { room_id: "c", expected_version: 3, changes: [] }
    ];
    const admitted = admitSettingsBatch(store, () => { throw new Error("no model rows, no census"); }, { items: [], role_batches: roles },
      "op-roles", OPERATOR, AT);
    expect(admitted.roles.map(r => r.room_id)).toEqual(["a", "b", "c"]);
    expect(claimRoleItem(store, "op-roles", "a", AT)).toBe(true);
    expect(claimRoleItem(store, "op-roles", "a", AT)).toBe(false);
    recordRoleResult(store, "op-roles", "a", "applied", null, AT);
    recordRoleResult(store, "op-roles", "a", "failed", "late", AT);
    expect(claimRoleItem(store, "op-roles", "b", AT)).toBe(true);
    // Room c stays queued (never reached before crash).
    expect(settingsBatchStatus(store, "op-roles", AT).items.map(i => [i.room_id, i.status])).toEqual([
      ["a", "applied"], ["b", "applying"], ["c", "queued"]
    ]);
    const status = settingsBatchStatus(store, "op-roles", "2026-12-15T12:10:00.000Z");
    expect(status.items[1]).toMatchObject({ room_id: "b", status: "uncertain", error: expect.stringMatching(/unknown/) });
    expect(status.items[2]).toMatchObject({ room_id: "c", status: "failed", error: expect.stringMatching(/stopped before applying/) });
    expect(status.counts).toMatchObject({ applied: 1, uncertain: 1, failed: 1 });
    expect(admitSettingsBatch(store, () => { throw new Error("unused"); }, { items: [], role_batches: roles }, "op-roles", OPERATOR, AT))
      .toMatchObject({ roles: [], replay: true });
  });

  it("lists active and recent batches read-only for reopen and reload", () => {
    const { store, env } = fleet(1);
    const rows = [row(store, env, "w00", "a")];
    admitSettingsBatch(store, () => env, { items: applyRows(previewModelBatch(store, env, rows), rows) }, "op-recent", OPERATOR, AT);
    const recent = recentSettingsBatches(batchReader(store.db), Date.parse(AT));
    expect(recent.map(b => [b.operation_id, b.status, b.counts.queued])).toEqual([["op-recent", "active", 1]]);
    expect(recentSettingsBatches(batchReader(store.db), Date.parse(AT) + 3_600_000)).toHaveLength(1);
    store.db.exec("UPDATE settings_batches SET status = 'complete'");
    expect(recentSettingsBatches(batchReader(store.db), Date.parse(AT) + 3_600_000)).toEqual([]);
  });
});

describe("portal settings batch actions", () => {
  it("previews, admits and reports a batch through the portal and shows it in the snapshot", async () => {
    const dataDir = tempDir("tt-settings-portal-");
    const roomDir = path.join(dataDir, "room");
    fs.mkdirSync(roomDir, { recursive: true });
    const service = new TalkingStickService({ db: openDatabase({ dataDir }), dataDir, hostId: "test-host",
      processLivenessChecker: () => "alive" });
    cleanups.push(() => service.close());
    const root = prepareServerRoot(dataDir);
    const store = new ServerStore(serverDatabasePath(root.dir));
    cleanups.push(() => store.close());
    const paths = serverPaths(root.dir);
    const lock = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: getCurrentProcessStartedAt() ?? "live",
      socket_path: paths.legacySocket, capabilities: ["worker_model", "worker_model_codex", "model_plans", "model_catalog_v1"] },
    () => "alive");
    cleanups.push(lock);
    const room = service.openRoom({ context_path: roomDir });
    service.joinPath({ agent_id: "codex:w00", context_path: roomDir, process_metadata: { host_id: "test-host", pid: process.pid,
      process_started_at: "start", session_kind: "harness_cli", display_name: "w00", harness_name: "codex",
      harness_session_id: "session-w00" } });
    addWorker(store, "w00", roomDir);
    addWorker(store, "w01", roomDir);
    const snap = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date());
    const fenceOf = (id: string) => snap.workers.find(w => w.id === id)!.model!.fence!;
    const operator: DerivedIdentity = { agent_id: OPERATOR, process_metadata: {} as never };
    const actions = new PortalActions(dataDir, new Set(PORTAL_ACTIONS.map(a => a.name)), Date.now, 60_000, undefined, operator);
    try {
      const items = ["w00", "w01"].map(id => ({ worker_id: id,
        edit: { model: "two", expected: { worker_id: id, fence: fenceOf(id), ...(id === "w00" ? { room_id: room.room_id } : {}) } } }));
      const preview = await actions.run("models.batch_preview", { request_id: "bp-1", args: { items } });
      expect(preview.status).toBe(200);
      const previewItems = (preview.body as { result: { items: Array<{ worker_id: string; status: string; confirmation: string }> } })
        .result.items;
      expect(previewItems.map(i => [i.worker_id, i.status])).toEqual([["w00", "ready"], ["w01", "ready"]]);
      const applyArgs = { items: items.map((item, i) => ({ ...item, confirmation: previewItems[i]!.confirmation })) };
      const apply = await actions.run("models.batch_apply", { request_id: "op-portal-1", args: applyArgs });
      expect(apply.status).toBe(200);
      expect((apply.body as { result: { operation_id: string; counts: { queued: number } } }).result)
        .toMatchObject({ operation_id: "op-portal-1", counts: { queued: 2 } });
      // After a portal restart the in-memory request cache is gone; the durable operation still answers.
      const fresh = new PortalActions(dataDir, new Set(PORTAL_ACTIONS.map(a => a.name)), Date.now, 60_000, undefined, operator);
      try {
        const again = await fresh.run("models.batch_apply", { request_id: "op-portal-1", args: applyArgs });
        expect((again.body as { result: { counts: { queued: number } } }).result.counts.queued).toBe(2);
        const changed = await fresh.run("models.batch_apply", { request_id: "op-portal-1",
          args: { items: applyArgs.items.slice(0, 1) } });
        expect(changed).toMatchObject({ status: 409, body: { ok: false, code: "request_id_conflict" } });
        const status = await fresh.run("models.batch_status", { request_id: "bs-1", args: { operation_id: "op-portal-1" } });
        expect((status.body as { result: { status: string } }).result.status).toBe("active");
      } finally { await fresh.close(); }
      expect(store.worker("w00")!.model_revision).toBe(1);
      const after = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date());
      expect(after.settings_batches?.map(b => b.operation_id)).toEqual(["op-portal-1"]);
      const peer = new PortalActions(dataDir, new Set(PORTAL_ACTIONS.map(a => a.name)), Date.now, 60_000, undefined,
        { agent_id: "codex:peer", process_metadata: {} as never });
      try {
        const refused = await peer.run("models.batch_apply", { request_id: "op-peer", args: applyArgs });
        expect(refused).toMatchObject({ status: 403, body: { code: "operator_only" } });
      } finally { await peer.close(); }
    } finally {
      await actions.close();
    }
  });

  it("persists terminal model outcome before overwrite, checks confirmed-bit on same-process & post-restart replay, isolates failed catalogs, and gates stream settings_batches on workers", async () => {
    const dataDir = tempDir("tt-settings-integration-");
    const roomDir = path.join(dataDir, "room");
    fs.mkdirSync(roomDir, { recursive: true });
    const service = new TalkingStickService({ db: openDatabase({ dataDir }), dataDir, hostId: "test-host",
      processLivenessChecker: () => "alive" });
    cleanups.push(() => service.close());
    const root = prepareServerRoot(dataDir);
    const store = new ServerStore(serverDatabasePath(root.dir));
    cleanups.push(() => store.close());
    const paths = serverPaths(root.dir);
    const lock = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: getCurrentProcessStartedAt() ?? "live",
      socket_path: paths.legacySocket, capabilities: ["worker_model", "worker_model_codex", "model_plans", "model_catalog_v1"] },
    () => "alive");
    cleanups.push(lock);
    const room = service.openRoom({ context_path: roomDir });
    service.joinPath({ agent_id: "codex:w00", context_path: roomDir, process_metadata: { host_id: "test-host", pid: process.pid,
      process_started_at: "start", session_kind: "harness_cli", display_name: "w00", harness_name: "codex",
      harness_session_id: "session-w00" } });
    addWorker(store, "w00", roomDir);
    addWorker(store, "w01", roomDir);
    // Mark w01's catalog failed -> must be isolated as blocked without failing w00.
    store.updateWorkerModelCatalog("w01", {
      models: [{ id: "one", label: "one" }, { id: "two", label: "two" }],
      default_model: "one", refresh_status: "failed", refresh_error: "offline", fetched_at: AT
    });
    const snap = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date());
    const fenceOf = (id: string) => snap.workers.find(w => w.id === id)!.model!.fence!;
    const operator: DerivedIdentity = { agent_id: OPERATOR, process_metadata: {} as never };
    const actions = new PortalActions(dataDir, new Set(PORTAL_ACTIONS.map(a => a.name)), Date.now, 60_000, undefined, operator);
    try {
      const items = ["w00", "w01"].map(id => ({ worker_id: id,
        edit: { model: "two", expected: { worker_id: id, fence: fenceOf(id), ...(id === "w00" ? { room_id: room.room_id } : {}) } } }));
      const preview = await actions.run("models.batch_preview", { request_id: "bp-int", args: { items } });
      expect(preview.status).toBe(200);
      const pItems = (preview.body as { result: { items: Array<{ worker_id: string; status: string; confirmation: string | null }> } }).result.items;
      expect(pItems.map(i => [i.worker_id, i.status])).toEqual([["w00", "ready"], ["w01", "blocked"]]);

      const applyArgs = { items: [{ ...items[0]!, confirmation: pItems[0]!.confirmation! }] };
      const first = await actions.run("models.batch_apply", { request_id: "op-int-1", args: applyArgs });
      expect(first.status).toBe(200);
      expect((first.body as { result: { counts: { queued: number } } }).result.counts.queued).toBe(1);

      // Worker finishes applied via updateWorkerModelChange, THEN another change overwrites model_change_json BEFORE any batch_status read!
      const liveChange = JSON.parse(store.worker("w00")!.model_change_json!);
      const nowIso = new Date().toISOString();
      store.updateWorkerModelChange("w00", { ...liveChange, status: "applied", updated_at: nowIso });
      store.updateWorkerModelChange("w00", { ...liveChange, request_id: "later-change-id", status: "queued", updated_at: nowIso });

      // Same-process replay MUST return live "applied" status (NOT stale "queued", NOT mislabeled "superseded")!
      const sameProcReplay = await actions.run("models.batch_apply", { request_id: "op-int-1", args: applyArgs });
      expect(sameProcReplay.status).toBe(200);
      expect((sameProcReplay.body as { result: { status: string; items: Array<{ status: string }> } }).result)
        .toMatchObject({ status: "complete", items: [{ status: "applied" }] });

      // Confirmed-bit mismatch MUST fail 409 request_id_conflict BOTH same-process and after restart!
      const mismatchSame = await actions.run("models.batch_apply", { request_id: "op-int-1", confirmed: true, args: applyArgs });
      expect(mismatchSame).toMatchObject({ status: 409, body: { ok: false, code: "request_id_conflict" } });
      const afterRestart = new PortalActions(dataDir, new Set(PORTAL_ACTIONS.map(a => a.name)), Date.now, 60_000, undefined, operator);
      try {
        const mismatchRestart = await afterRestart.run("models.batch_apply", { request_id: "op-int-1", confirmed: true, args: applyArgs });
        expect(mismatchRestart).toMatchObject({ status: 409, body: { ok: false, code: "request_id_conflict" } });
      } finally { await afterRestart.close(); }

      // Stream filterSnapshot & eventMatchesAllowedData gate settings_batches on workers data access.
      const fullSnap = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date());
      expect(fullSnap.settings_batches?.length).toBe(1);
      const withWorkers = filterPortalSnapshot(fullSnap, new Set(["workers"]), "l1", 1);
      const withoutWorkers = filterPortalSnapshot(fullSnap, new Set(["rooms"]), "l1", 1);
      expect((withWorkers.settings_batches as Array<{ operation_id: string }> | undefined)?.map(b => b.operation_id)).toEqual(["op-int-1"]);
      expect(withoutWorkers.settings_batches).toBeUndefined();
      const envFrame = { api: 1 as const, launch: "l1", rev: 2, kind: "settings_batches" as const, payload: fullSnap.settings_batches };
      expect(eventMatchesAllowedData(envFrame, new Set(["workers"]))).toBe(true);
      expect(eventMatchesAllowedData(envFrame, new Set(["rooms"]))).toBe(false);
    } finally {
      await actions.close();
    }
  });

  it("executes a batch-admitted change for a busy worker safely on idle in the same session without interrupt or restart", async () => {
    const dataDir = tempDir("tt-settings-idle-drain-");
    const roomDir = path.join(dataDir, "room");
    fs.mkdirSync(roomDir, { recursive: true });
    const service = new TalkingStickService({ db: openDatabase({ dataDir }), dataDir, hostId: "test-host",
      processLivenessChecker: () => "alive" });
    cleanups.push(() => service.close());
    const root = prepareServerRoot(dataDir);
    const store = new ServerStore(serverDatabasePath(root.dir));
    cleanups.push(() => store.close());
    const paths = serverPaths(root.dir);
    const lock = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: getCurrentProcessStartedAt() ?? "live",
      socket_path: paths.legacySocket, capabilities: ["worker_model", "worker_model_claude", "model_plans", "model_catalog_v1"] },
    () => "alive");
    cleanups.push(lock);
    const room = service.openRoom({ context_path: roomDir });
    service.joinPath({ agent_id: "claude:w-drain", context_path: roomDir, process_metadata: { host_id: "test-host", pid: process.pid,
      process_started_at: "start", session_kind: "harness_cli", display_name: "w-drain", harness_name: "claude",
      harness_session_id: "session-drain-1" } });

    const setModelCalls: string[] = [];
    const interruptCalls: number[] = [];
    let emitEvent!: (event: WorkerEvent) => void;
    let spawnCount = 0;

    const fakeAdapter: HarnessAdapter = {
      harness: "claude",
      capabilities: () => ({ prompt: true, resume: true, interrupt: true, approvals: false, model_switch: "next_turn" }),
      async start(_spec, generation, onSpawn) {
        spawnCount += 1;
        const procStarted = getCurrentProcessStartedAt() ?? "live";
        onSpawn({ pid: process.pid, pgid: process.pid, processStartedAt: procStarted });
        const handle: WorkerHandle = {
          pid: process.pid,
          processStartedAt: procStarted,
          pgid: process.pid,
          generation,
          sessionId: () => "session-drain-1",
          onEvent(listener) {
            emitEvent = listener;
            queueMicrotask(() => {
              emitEvent({ type: "session", session_id: "session-drain-1" });
              emitEvent({
                type: "model",
                thread_model: "one",
                thread_model_source: "observed",
                catalog: {
                  models: [
                    { id: "one", label: "One", applies_live: true },
                    { id: "two", label: "Two", applies_live: true }
                  ],
                  default_model: "one",
                  capabilities: { timing: "when_idle", refresh_mode: "live", effort: "unsupported", reset: "native" },
                  fetched_at: AT
                }
              });
              emitEvent({ type: "turn_started", native_turn_id: "turn-busy-1" });
            });
          },
          async submit() { return "written"; },
          async interrupt() { interruptCalls.push(1); return "interrupted"; },
          async answerApproval() {},
          async setModel(opts) {
            setModelCalls.push(String(opts.model));
            return { status: "applied", model: String(opts.model) };
          },
          async probe() { return "alive"; },
          async stop() {}
        };
        return handle;
      }
    };

    store.addWorker({
      worker_id: "w-drain", harness: "claude", cwd: roomDir,
      permissions: { harness: "claude", mode: "default" }, env: []
    }, OPERATOR, AT);

    const daemon = new Server({
      store,
      adapters: { claude: fakeAdapter },
      dataDir,
      stateDir: root.dir,
      processLiveness: () => "alive"
    });

    try {
      daemon.reconcileStartup();
      await daemon.tick();
      await new Promise(r => setTimeout(r, 30));
      expect(store.latestGeneration("w-drain")?.state).toBe("busy");

      // Preview while busy, admit durably through PortalActions -> waits safely while busy (0 interrupts, 0 setModel calls).
      const snap = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date());
      const wFence = snap.workers.find(w => w.id === "w-drain")!.model!.fence!;
      const operator: DerivedIdentity = { agent_id: OPERATOR, process_metadata: {} as never };
      const actions = new PortalActions(dataDir, new Set(PORTAL_ACTIONS.map(a => a.name)), Date.now, 60_000, undefined, operator);
      try {
        const items = [{ worker_id: "w-drain", edit: { model: "two", expected: { worker_id: "w-drain", fence: wFence, room_id: room.room_id } } }];
        const prev = await actions.run("models.batch_preview", { request_id: "bp-drain", args: { items } });
        expect(prev.status).toBe(200);
        const pItem = (prev.body as { result: { items: Array<{ confirmation: string; status: string; state: string }> } }).result.items[0]!;
        expect(pItem).toMatchObject({ status: "ready", state: "busy" });

        const app = await actions.run("models.batch_apply", {
          request_id: "op-drain-1",
          args: { items: [{ ...items[0]!, confirmation: pItem.confirmation }] }
        });
        expect(app.status).toBe(200);
        expect((app.body as { result: { items: Array<{ status: string }> } }).result.items[0]!.status).toBe("waiting_busy");

        await daemon.tick();
        expect(setModelCalls).toEqual([]);
        expect(interruptCalls).toEqual([]);

        // Busy turn completes -> worker transitions to idle -> daemon automatically applies queued model on the SAME session/generation!
        emitEvent({ type: "turn_completed", native_turn_id: "turn-busy-1", outcome: "success" });
        await new Promise(r => setTimeout(r, 40));
        await daemon.tick();
        await new Promise(r => setTimeout(r, 40));

        expect(setModelCalls).toEqual(["two"]);
        expect(interruptCalls).toEqual([]);
        expect(spawnCount).toBe(1);
        expect(store.latestGeneration("w-drain")?.generation).toBe(1);
        expect(store.latestGeneration("w-drain")?.session_id).toBe("session-drain-1");

        const done = await actions.run("models.batch_status", { request_id: "bs-drain", args: { operation_id: "op-drain-1" } });
        expect(done.status).toBe(200);
        expect((done.body as { result: { status: string; items: Array<{ status: string }> } }).result)
          .toMatchObject({ status: "complete", items: [{ status: "applied" }] });
      } finally {
        await actions.close();
      }
    } finally {
      await daemon.shutdown();
    }
  });

  it("removes worker-owned settings_batch_items on worker deletion while preserving replay identity and role items", () => {
    const { store, env } = fleet(1);
    const rows = [row(store, env, "w00", "a")];
    const preview = previewModelBatch(store, env, rows);

    // Single-worker batch: after w00 is removed, its item is deleted, recentSettingsBatches hides the empty batch,
    // and settings_batches still enforces operation_id replay and payload conflict.
    const soloInput = { items: applyRows(preview, rows) };
    admitSettingsBatch(store, () => env, soloInput, "op-gc-solo", OPERATOR, AT);
    // Role-only batch: removing w00 leaves room-scoped role items intact and visible.
    admitSettingsBatch(store, () => env, {
      items: [],
      role_batches: [{ room_id: "a" }]
    }, "op-gc-role", OPERATOR, AT);
    expect(recentSettingsBatches(store, Date.parse(AT)).map(b => b.operation_id)).toEqual(["op-gc-role", "op-gc-solo"]);

    expect(store.removeWorker("w00")).toBe(true);
    expect(recentSettingsBatches(store, Date.parse(AT)).map(b => b.operation_id)).toEqual(["op-gc-role"]);
    expect(admitSettingsBatch(store, () => env, soloInput, "op-gc-solo", OPERATOR, AT).replay).toBe(true);
    expect(() => admitSettingsBatch(store, () => env, {
      items: [],
      role_batches: [{ room_id: "r-conflict" }]
    }, "op-gc-solo", OPERATOR, AT)).toThrow(/different set of changes/);
    expect(settingsBatchStatus(store, "op-gc-solo", AT)).toMatchObject({ status: "complete", counts: { total: 0 }, items: [] });
  });
});
