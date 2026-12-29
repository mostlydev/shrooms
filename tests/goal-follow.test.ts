import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { TalkingStickService, type ProcessMetadata } from "../src/index.js";
import { appendEnvelopeNote } from "../src/native-wake.js";

const HOST = "local";
const MEMBER = "grok:worker";
const PEER = "grok:peer";
const KEEPER = "codex:keeper";
const OPERATOR = "human:operator";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

async function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-follow-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "room");
  fs.mkdirSync(workspace);
  let now = Date.parse("2026-12-28T12:00:00Z");
  const service = new TalkingStickService({ dataDir: path.join(root, "data"), hostId: HOST, now: () => new Date(now),
    processLivenessChecker: () => "alive", nativeWakeTransport: { deliver: async () => ({ outcome: "queued" as const }) } });
  cleanup.push(() => service.close());
  const process = (name: string, harness: string, pid: number): ProcessMetadata => ({ host_id: HOST, pid, process_started_at: "start",
    session_kind: "harness_cli", display_name: harness, harness_name: harness, harness_session_id: `harness:${name}`,
    harness_host_id: HOST, harness_pid: pid, harness_process_started_at: "start" });
  const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace, process_metadata: process("worker", "grok", 11) }).room_id;
  service.joinPath({ agent_id: PEER, context_path: workspace, process_metadata: process("peer", "grok", 12) });
  const endpoint = { transport: "codex_queue" as const, address: "keeper", secret: null, harness_session_id: "harness:keeper",
    host_id: HOST, pid: 21, process_started_at: "start" };
  service.registerKeeper({ alias: "boss", agent_id: KEEPER, endpoint });
  const ask = async (agent_id = KEEPER, to = [MEMBER]) => (await service.askRoom({ agent_id, room_id: roomId, to, body: "ship it",
    process_metadata: process("keeper", "codex", 21), ...(agent_id === KEEPER ? { return_address: endpoint } : {}) })).request_id;
  const goal = () => service.addGoal({ room_id: roomId, agent_id: MEMBER, brief: "Ship", completion_criterion: "Shipped" }).goal_id;
  // The next envelope a member gets, as its hook receives it.
  const envelope = (agent = MEMBER, body = "hello") => {
    service.sendMessage({ agent_id: OPERATOR, room_id: roomId, to_agent_id: agent, body });
    const text = service.prepareGrokHookDelivery({ context_path: workspace, harness_session_id: agent === MEMBER ? "harness:worker" : "harness:peer" })!;
    service.acknowledgeNativeDelivery({ agent_id: agent, token: /ack: tt ack (\S+)/.exec(text)![1],
      harness_session_id: agent === MEMBER ? "harness:worker" : "harness:peer", host_id: HOST });
    return text;
  };
  service.joinPath({ agent_id: OPERATOR, context_path: workspace });
  return { service, roomId, ask, goal, envelope, minutes: (count: number) => { now += count * 60_000; },
    follow: (goal_id: string, request_id: string | null, agent_id = MEMBER, session = "keeper") =>
      service.followGoal({ room_id: roomId, agent_id, goal_id, request_id,
        ...(agent_id === KEEPER ? { process_metadata: process(session, "codex", 21) } : {}) }) };
}

test("reminds the worker once per interval, on an envelope it was getting anyway", async () => {
  const t = await setup();
  const id = await t.ask();
  t.follow(t.goal(), id);
  t.envelope();
  t.minutes(44);
  expect(t.envelope()).not.toContain("Reminder");
  t.minutes(2);
  const events = () => (t.service.db.prepare("SELECT COUNT(*) n FROM room_events").get() as { n: number }).n;
  const before = events();
  const text = t.envelope();
  expect(events()).toBe(before + 1);
  expect(text).toMatch(new RegExp(`\n  hello\nReminder: the keeper has heard nothing on G1 for 46 min\\. .*tt msg reply ${id} --stdin\\. If not, send nothing\\.\n\\[/talking-stick\\]$`));
  expect(t.envelope()).not.toContain("Reminder");
  t.minutes(46);
  expect(t.envelope()).toContain("for 92 min");
});

test("does not count time the computer slept", async () => {
  const t = await setup();
  const id = await t.ask();
  t.service.useAwakeTime({ asleepBetween: (from, to) => to - from >= 180 * 60_000 ? 180 * 60_000 : 0 });
  t.follow(t.goal(), id);
  t.minutes(180 + 44);
  expect(t.envelope()).not.toContain("Reminder");
  t.minutes(2);
  expect(t.envelope()).toContain("Reminder");
});

test("stays quiet after a report, a closed goal or an unfollow, and never tells another member", async () => {
  const t = await setup();
  const id = await t.ask();
  const goal = t.goal();
  t.follow(goal, id);
  t.minutes(50);
  expect(t.envelope(PEER)).not.toContain("Reminder");
  t.service.replyToRequest({ agent_id: MEMBER, request_id: id, body: "merged" });
  expect(t.envelope()).not.toContain("Reminder");
  t.minutes(50);
  t.follow(goal, null);
  expect(t.envelope()).not.toContain("Reminder");
  t.follow(goal, id);
  t.minutes(50);
  t.service.closeGoal({ room_id: t.roomId, agent_id: MEMBER, goal_id: goal, status: "done", evidence: "shipped" });
  expect(t.envelope()).not.toContain("Reminder");
});

test("names every goal of one request in one line", async () => {
  const t = await setup();
  const id = await t.ask();
  t.follow(t.goal(), id);
  t.follow(t.goal(), id);
  t.minutes(50);
  expect(t.envelope().match(/^Reminder: .* on G1, G2 for/gm)).toHaveLength(1);
  expect(t.envelope()).not.toContain("Reminder");
});

test("follows the request to whoever it is addressed to now", async () => {
  const t = await setup();
  const id = await t.ask();
  t.follow(t.goal(), id);
  t.minutes(50);
  t.service.db.prepare("UPDATE visitor_requests SET recipients_json = ?").run(JSON.stringify([PEER]));
  expect(t.envelope(MEMBER)).not.toContain("Reminder");
  expect(t.envelope(PEER)).toContain("Reminder");
});

test("links only a keeper's request in the same room, by its recipient, keeper or operator", async () => {
  const t = await setup();
  const goal = t.goal();
  const id = await t.ask();
  expect(() => t.follow(goal, id, PEER)).toThrow("Only the member that request went to");
  const outsider = await t.ask("codex:outsider");
  expect(() => t.follow(goal, outsider)).toThrow("Follow a keeper's request");
  expect(t.follow(goal, id, KEEPER)).toEqual({ goal_id: goal, request_id: id });
  expect(() => t.follow(goal, null, PEER)).toThrow("Only the member that request went to");
  expect(() => t.follow(goal, null, KEEPER, "another-session")).toThrow("Only the member that request went to");
  expect(t.follow(goal, null, OPERATOR)).toEqual({ goal_id: goal, request_id: null });
  t.service.closeGoal({ room_id: t.roomId, agent_id: MEMBER, goal_id: goal, status: "done", evidence: "shipped" });
  expect(() => t.follow(goal, id)).toThrow("already done");
});

test("shortens a long goal list, and stays due when the line does not fit the hook", async () => {
  const t = await setup();
  const id = await t.ask();
  t.envelope();
  for (let n = 0; n < 75; n++) t.follow(t.goal(), id);
  t.minutes(50);
  t.service.sendMessage({ agent_id: OPERATOR, room_id: t.roomId, to_agent_id: MEMBER, body: "x".repeat(3_850) });
  const full = t.envelope(MEMBER, "y".repeat(3_930));
  expect(full).toContain("y".repeat(3_930));
  expect(full).not.toContain("Reminder");
  expect(Buffer.byteLength(full)).toBeLessThanOrEqual(8_000);
  expect(t.service.db.prepare("SELECT COUNT(*) n FROM goal_requests WHERE reminded_at IS NOT NULL").get()).toEqual({ n: 0 });
  expect(t.envelope()).toContain("on G1, G2, G3 and 72 more for 50 min");
});

test("leaves an envelope alone when the note would not fit, or its end is not the boundary", () => {
  expect(appendEnvelopeNote("body", "note")).toBeNull();
  expect(appendEnvelopeNote(`${"x".repeat(200_000)}\n[/talking-stick]`, "note")).toBeNull();
  expect(appendEnvelopeNote("body\n[/talking-stick]", "note")).toBe("body\nnote\n[/talking-stick]");
});
