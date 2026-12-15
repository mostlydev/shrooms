import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { TalkingStickService } from "../src/service.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { pumpCodexKeeper } from "../src/server/codex-keeper.js";
import type { KeeperQuestion } from "../src/server/adapters/codex-keeper-session.js";
import type { WorkerSpec } from "../src/server/adapter.js";
import { FakeHandle } from "./fixtures/server-fake.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-bridge-"));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const live = new Set<number>();
  const deliver = vi.fn(() => ({ outcome: "failed" as const }));
  const service = new TalkingStickService({ dataDir, nativeWakeTransport: { deliver },
    processLivenessChecker: p => live.has(p.pid!) ? "alive" : "gone" });
  cleanup.push(() => service.close());
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => store.close());
  const bridge = createRoomBridge(service, { dataDir });
  const alias = "atlas", profile = "a".repeat(32), workerId = "keeper-atlas";
  const spec: WorkerSpec = { worker_id: workerId, harness: "codex", cwd: dataDir, env: [],
    permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" },
    keeper: { alias, remote_control: false, profile_id: profile } };
  const now = () => new Date().toISOString();
  store.addWorker(spec, "human:operator", now());
  const send = (body: string) => service.messageKeeper({ alias, agent_id: "human:operator", body });
  const read = () => service.readKeeperConversation(alias, 30);
  let owned = true;
  const start = (generation: number, session = "exact-thread") => {
    const pid = 1000 + generation;
    live.add(pid);
    const askKeeper = vi.fn(async (question: KeeperQuestion): Promise<string | null> => {
      if (!question.current() || !question.bind("turn-" + question.requestId)) return null;
      return "answer " + question.text;
    });
    const handle = Object.assign(new FakeHandle({ ...spec, resume_session_id: session }, generation, pid), { askKeeper });
    store.recordGeneration({ worker_id: workerId, generation, pid, process_started_at: handle.processStartedAt,
      pgid: pid, session_id: session, state: "idle", started_at: now() });
    const pump = () => pumpCodexKeeper({ store, bridge, workerId, handle, alias, profile, current: () => owned, now });
    const stop = () => { live.delete(pid); store.endGeneration(workerId, generation, now(), { reason: "stop" }); };
    return { pump, askKeeper, stop, handle };
  };
  return { dataDir, start, deliver, read, send, service, store, lose: () => { owned = false; } };
}

it("preserves the inbox and answers once from the same thread after a restart", async () => {
  const f = fixture();
  const first = f.start(1);
  await first.pump();
  expect(f.service.listKeepers()[0]).toMatchObject({ transport: "server_codex", reachable: true });
  const inbox = f.read().inbox;
  expect(inbox).toBeTruthy();
  expect((await f.send("one")).delivery_status).toBe("queued");
  await first.pump();
  await first.pump();
  first.stop();
  const second = f.start(2);
  await second.pump();
  expect(f.read().inbox).toBe(inbox);
  await f.send("two");
  await second.pump();
  expect(f.read().messages.map(m => m.body)).toEqual(["one", "answer one", "two", "answer two"]);
  expect(first.askKeeper).toHaveBeenCalledTimes(1);
  expect(second.askKeeper).toHaveBeenCalledTimes(1);
  expect(f.deliver).not.toHaveBeenCalled();
  expect(f.service.unregisterServerKeeper({ alias: "atlas", processes: [
    { pid: 1001, session_id: "exact-thread", process_started_at: "start-1001" }] })).toBe(false);
  second.stop();
  expect(f.service.unregisterServerKeeper({ alias: "atlas", processes: [
    { pid: 1002, session_id: "exact-thread", process_started_at: "start-1002" }] })).toBe(true);
});

it.each(["crossed", "owner", "inbox", "unbound", "late"])("holds %s delivery without replay", async mode => {
  const f = fixture();
  const first = f.start(1);
  await first.pump();
  await f.send("private");
  first.askKeeper.mockImplementation(async question => {
    if (mode !== "unbound") expect(question.bind("turn")).toBe(true);
    if (mode === "owner") f.lose();
    if (mode === "inbox") f.service.db.prepare("UPDATE keeper_inboxes SET address='changed'").run();
    if (mode === "crossed") f.store.db.prepare("UPDATE inputs SET native_turn_id='other'").run();
    if (mode === "late") first.stop();
    return "bad";
  });
  await first.pump().catch(() => {});
  expect(f.read().messages.map(m => m.delivery)).toEqual(["held"]);
  if (mode === "late") await f.start(2).pump();
  expect(first.askKeeper).toHaveBeenCalledTimes(1);
  expect(f.read().messages).toHaveLength(1);
});

it("refuses a different session, a live predecessor and an external registration", async () => {
  const f = fixture();
  const first = f.start(1);
  await first.pump();
  expect(() => f.service.registerKeeper({ alias: "other", agent_id: "codex:other",
    endpoint: { transport: "server_codex" as never, address: "fake", secret: null } })).toThrow(/transport/);
  await expect(f.start(2).pump()).rejects.toThrow(/prior registration/);
  first.stop();
  await expect(f.start(3, "replacement").pump()).rejects.toThrow(/prior registration/);
});

it("only the daemon reads assigned references and never wakes a personal queue or acknowledges a notice", async () => {
  const f = fixture();
  const first = f.start(1);
  await first.pump();
  const context_path = path.join(f.dataDir, "room");
  fs.mkdirSync(context_path);
  fs.writeFileSync(path.join(context_path, "package.json"), "{}");
  const agent_id = "claude:member";
  const { room_id } = f.service.joinPath({ agent_id, context_path });
  f.service.setRoomKeeper({ room_id, agent_id: "human:operator", alias: "atlas" });
  const { goal_id } = f.service.addGoal({ room_id, agent_id, brief: "Private title", completion_criterion: "Done" });
  f.service.closeGoal({ room_id, goal_id, agent_id, status: "done", evidence: "Private evidence" });
  await f.service.flushWakes();
  await expect(f.service.messageKeeper({ alias: "atlas", agent_id, body: "not an operator" })).rejects.toThrow(/operator/);
  await f.send("what is pending?");
  await first.pump();
  const sent = first.askKeeper.mock.calls[0]![0].text;
  expect(sent).toContain(room_id);
  expect(sent).toContain('"kind":"notice"');
  expect(sent).not.toContain("Private evidence");
  const row = f.service.db.prepare("SELECT status, token, acknowledged_at FROM keeper_deliveries WHERE room_id=?")
    .get(room_id) as { token: string };
  expect(row).toMatchObject({ status: "queued", acknowledged_at: null });
  expect(sent).not.toContain(row.token);
  expect(f.deliver).not.toHaveBeenCalled();
});

it.each(["traffic", "unassigned before send", "unassigned after send"])("checks room scope only before submission: %s", async mode => {
  const f = fixture();
  const first = f.start(1);
  await first.pump();
  const context_path = path.join(f.dataDir, "room");
  fs.mkdirSync(context_path);
  fs.writeFileSync(path.join(context_path, "package.json"), "{}");
  const agent_id = "claude:member";
  const { room_id } = f.service.joinPath({ agent_id, context_path });
  const assign = (alias: string | null) => f.service.setRoomKeeper({ room_id, agent_id: "human:operator", alias });
  assign("atlas");
  const notice = async (brief: string) => {
    const { goal_id } = f.service.addGoal({ room_id, agent_id, brief, completion_criterion: "Done" });
    f.service.closeGoal({ room_id, goal_id, agent_id, status: "done", evidence: "Done" });
    await f.service.flushWakes();
  };
  await notice("original");
  await f.send("pending?");
  first.askKeeper.mockImplementation(async q => {
    expect(q.text).toContain(room_id);
    if (mode === "unassigned before send") {
      assign(null);
      expect(q.current()).toBe(false);
      return null;
    }
    await notice("during preflight");
    expect(q.current()).toBe(true);
    if (mode === "unassigned after send") assign(null);
    else await notice("during turn/start");
    expect(q.bind("turn")).toBe(true);
    return "answer";
  });
  if (mode === "unassigned before send") {
    await expect(first.pump()).rejects.toThrow(/unconfirmed/);
    expect(f.read().messages.map(m => m.delivery)).toEqual(["held"]);
  } else {
    await first.pump();
    expect(f.read().messages.map(m => m.body)).toEqual(["pending?", "answer"]);
  }
});
