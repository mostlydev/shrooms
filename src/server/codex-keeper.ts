import { createHash } from "node:crypto";
import type { CodexKeeperOwner, KeeperProcess } from "../keeper-link.js";
import type { WorkerHandle } from "./adapter.js";
import type { ServerStore } from "./state.js";
import type { RoomBridge } from "./room-bridge.js";

interface Context {
  store: ServerStore;
  bridge: RoomBridge;
  workerId: string;
  handle: WorkerHandle;
  alias: string;
  profile: string;
  current(): boolean;
  now(): string;
}

/** A held question is deliberately never picked up by another generation. */
export async function pumpCodexKeeper(ctx: Context): Promise<void> {
  const { store, bridge, workerId, handle, alias, profile, now } = ctx;
  const session = handle.sessionId();
  const generation = handle.generation;
  const channel = bridge.codexKeeper;
  if (!session || !channel || !handle.askKeeper) throw new Error("Missing keeper channel.");
  const inbox = createHash("sha256").update(JSON.stringify(["server_codex", workerId, profile, session])).digest("hex");
  const version = store.worker(workerId)?.desired_version;
  const current = () => {
    if (!ctx.current() || handle.sessionId() !== session) return false;
    const row = store.latestGeneration(workerId);
    const worker = store.worker(workerId);
    if (!worker || worker.desired_version !== version || worker.desired !== "running" || worker.hold_reason || worker.restart_next || worker.fresh_next ||
        !row || row.generation !== generation || row.ended_at || row.session_id !== session ||
        row.pid !== handle.pid || row.process_started_at !== handle.processStartedAt) return false;
    const spec = JSON.parse(worker.spec_json);
    return spec.harness === "codex" && spec.keeper?.profile_id === profile && spec.keeper.alias === alias;
  };
  const owner: CodexKeeperOwner = {
    worker_id: workerId, alias, generation, inbox_id: inbox, session_id: session,
    pid: handle.pid, process_started_at: handle.processStartedAt, current,
    previous: store.db.prepare<[string, number], KeeperProcess & { generation: number }>(
      `SELECT generation, session_id, pid, process_started_at FROM generations WHERE worker_id=? AND generation<?
       AND pid IS NOT NULL AND session_id IS NOT NULL AND process_started_at IS NOT NULL`).all(workerId, generation)
  };
  const question = store.transaction(() => {
    if (!current()) return null;
    channel.attach(owner);
    const row = channel.claim(owner);
    if (!row) return null;
    store.journalInput({ input_id: row.request_id, worker_id: workerId, generation, mode: "start_turn",
      created_at: now(), source: "keeper:" + inbox });
    store.updateInput(row.request_id, workerId, generation, "dispatching", now());
    return row;
  });
  if (!question) return;
  const id = question.request_id;
  let bound: string | undefined;
  const dispatching = () => current() && !!store.db.prepare(`SELECT 1 FROM inputs WHERE input_id=? AND worker_id=?
    AND generation=? AND source=? AND state='dispatching' AND native_turn_id IS NULL`)
    .get(id, workerId, generation, "keeper:" + inbox);
  const reply = await handle.askKeeper({
    threadId: session, requestId: id, text: question.body, current: () => dispatching() && question.canSend(),
    bind: turn => store.transaction(() => {
      if (bound || !dispatching() || !question.check()) return false;
      const recorded = store.db.prepare(`UPDATE inputs SET native_turn_id=?, state='accepted', updated_at=?
        WHERE input_id=? AND worker_id=? AND generation=? AND source=? AND state='dispatching' AND native_turn_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM inputs WHERE worker_id=? AND generation=? AND native_turn_id=?)`)
        .run(turn, now(), id, workerId, generation, "keeper:" + inbox, workerId, generation, turn);
      if (!recorded.changes) return false;
      bound = turn;
      return true;
    })
  });
  if (!store.db.open) return;
  const failed = store.transaction(() => {
    if (!current()) return false;
    if (reply && bound && store.db.prepare(`SELECT 1 FROM inputs WHERE input_id=? AND worker_id=? AND generation=?
        AND source=? AND native_turn_id=? AND (state='accepted' OR (state='completed' AND turn_outcome='success'))`)
        .get(id, workerId, generation, "keeper:" + inbox, bound) && question.check(reply)) {
      store.completeTurn(workerId, generation, bound, "success", now());
    } else {
      store.updateInput(id, workerId, generation, "uncertain", now());
      return true;
    }
  });
  if (failed) throw new Error("Keeper response unconfirmed.");
}
