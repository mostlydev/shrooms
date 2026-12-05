import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { expect, test } from "vitest";

interface Member { id: string; harness?: string; worker_id?: string | null }
interface Room { id: string; name: string; agents: Member[] }
interface Worker { id: string; harness: string; room_id: string | null; agent_id: string | null; hold_reason?: string | null }
interface Need {
  id: string; kind: string; room_id: string | null; subject_id: string; summary: string;
  hold?: { reason: string | null; folder_missing: boolean; stale: string | null; boots_held: number };
}
interface State { rooms: Map<string, Room>; workers: Map<string, Worker> }
interface Client {
  memberLabel(member: Member | string, room?: Room | null): string;
  memberLabelAcrossRooms(member: Member | string, room?: Room | null): string;
  memberDetail(member: Member | string): string;
  workerLabel(worker: Worker, state: State): string;
  workerLabelAcrossRooms(worker: Worker, state: State): string;
  needText(need: Need, state: State): string;
}

function loadClient(): Client {
  const sandbox: { RoomsPortal?: Client } = {};
  vm.runInNewContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), sandbox);
  return sandbox.RoomsPortal!;
}

const client = loadClient();
const agent = (id: string): Member => ({ id, harness: id.split(":", 1)[0]! });
const room = (name: string, ...ids: string[]): Room => ({ id: `room-${name}`, name, agents: ids.map(agent) });
const state = (rooms: Room[], workers: Worker[] = []): State => ({
  rooms: new Map(rooms.map(entry => [entry.id, entry])), workers: new Map(workers.map(entry => [entry.id, entry]))
});

test("a member is named by its harness when it is the only one of that harness in the room", () => {
  const here = room("alpha", "claude:1a2b3c4d", "codex:5e6f7a8b");
  expect(here.agents.map(member => client.memberLabel(member, here))).toEqual(["claude", "codex"]);
  expect(client.memberDetail(here.agents[0]!)).toBe("claude:1a2b3c4d");
});

test("two members of one harness each gain the shortest id part that tells them apart", () => {
  const here = room("alpha", "claude:1a2b3c4d", "claude:9f8e7d6c", "codex:5e6f7a8b");
  expect(here.agents.map(member => client.memberLabel(member, here))).toEqual(["claude 1a2b", "claude 9f8e", "codex"]);
});

test("the id part grows past four characters until it is unique in the room", () => {
  const here = room("alpha", "claude:1a2b3c4d", "claude:1a2b3fff", "claude:1a2b3c4e");
  expect(here.agents.map(member => client.memberLabel(member, here)))
    .toEqual(["claude 1a2b3c4d", "claude 1a2b3f", "claude 1a2b3c4e"]);
});

test("a member's label does not depend on members of the same harness in another room", () => {
  const here = room("alpha", "claude:1a2b3c4d");
  const there = room("beta", "claude:9f8e7d6c");
  expect(client.memberLabel(here.agents[0]!, here)).toBe("claude");
  expect(client.memberLabel(there.agents[0]!, there)).toBe("claude");
});

test("a person is named by their username, and an id given as text works like a member", () => {
  const here = room("alpha", "claude:1a2b3c4d");
  expect(client.memberLabel("human:operator", here)).toBe("operator");
  expect(client.memberLabel("claude:1a2b3c4d", here)).toBe("claude");
  // A sender who has left is still told apart from the member of that harness who is present.
  expect(client.memberLabel("claude:ffff0000", here)).toBe("claude ffff");
});

test("a declared harness wins over the id prefix, and an id with no harness part is shown as it is", () => {
  const here: Room = { id: "room-alpha", name: "alpha", agents: [{ id: "agy:cc33dd44", harness: "antigravity" }] };
  expect(client.memberLabel(here.agents[0]!, here)).toBe("antigravity");
  expect(client.memberLabel("solo", null)).toBe("solo");
  expect(client.memberLabel({ id: "" }, null)).toBe("");
});

test("in a list that spans rooms the label is followed by the room's short name", () => {
  const here = room("alpha", "claude:1a2b3c4d", "claude:9f8e7d6c");
  expect(client.memberLabelAcrossRooms(here.agents[0]!, here)).toBe("claude 1a2b · alpha");
  expect(client.memberLabelAcrossRooms("grok:aa11bb22", null)).toBe("grok");
});

test("a worker is named as its member, or by its harness when it is not a member yet", () => {
  const here = room("alpha", "claude:1a2b3c4d", "claude:9f8e7d6c");
  const workers: Worker[] = [
    { id: "w-member", harness: "claude", room_id: here.id, agent_id: "claude:1a2b3c4d" },
    { id: "w-codex", harness: "codex", room_id: here.id, agent_id: null },
    { id: "w-grok-1", harness: "grok", room_id: here.id, agent_id: null },
    { id: "w-grok-2", harness: "grok", room_id: here.id, agent_id: null },
    { id: "w-roomless", harness: "grok", room_id: null, agent_id: null }
  ];
  const all = state([here], workers);
  expect(workers.map(worker => client.workerLabel(worker, all)))
    .toEqual(["claude 1a2b", "codex", "grok w-grok-1", "grok w-grok-2", "grok"]);
  expect(client.workerLabelAcrossRooms(workers[1]!, all)).toBe("codex · alpha");
  expect(client.workerLabelAcrossRooms(workers[4]!, all)).toBe("grok");
});

test("needs name their subject by label, never by full id, and unknown kinds keep the summary", () => {
  const here = room("alpha", "claude:1a2b3c4d");
  const all = state([here], [{ id: "w1", harness: "codex", room_id: here.id, agent_id: null, hold_reason: "auth_required" }]);
  const need = (kind: string, subject: string, summary: string): Need =>
    ({ id: `${kind}:${subject}`, kind, room_id: here.id, subject_id: subject, summary });
  expect(client.needText(need("lost_agent", "claude:1a2b3c4d", "claude:1a2b3c4d is lost"), all)).toBe("claude · alpha is lost");
  expect(client.needText(need("held_worker", "w1", "w1 is held: auth_required"), all)).toBe("codex · alpha is held: auth_required");
  // A worker the theme was not sent falls back to what the snapshot said.
  expect(client.needText(need("held_worker", "w-unknown", "w-unknown is held: crash_loop"), all)).toBe("w-unknown is held: crash_loop");
  expect(client.needText(need("blocker", "B1", "Approve the merge"), all)).toBe("Approve the merge");
  expect(client.needText(need("something_new", "x", "A kind this client has not met"), all)).toBe("A kind this client has not met");
});

test("a held worker's need is named through its room member, without the workers section, and says when the folder is gone", () => {
  const here: Room = { id: "room-alpha", name: "alpha", agents: [
    { id: "claude:1a2b3c4d", harness: "claude", worker_id: "w-one" }, { id: "claude:9f8e7d6c", harness: "claude", worker_id: "w-two" }
  ] };
  const withoutWorkers = state([here]);
  const need = (subject: string, hold: Need["hold"]): Need =>
    ({ id: `held_worker:${subject}`, kind: "held_worker", room_id: here.id, subject_id: subject, summary: `${subject} is held`, hold });
  expect(client.needText(need("w-one", { reason: "auth_required", folder_missing: false, stale: null, boots_held: 0 }), withoutWorkers))
    .toBe("claude 1a2b · alpha is held: auth_required");
  expect(client.needText(need("w-two", { reason: "crash_loop", folder_missing: true, stale: "folder_missing", boots_held: 0 }), withoutWorkers))
    .toBe("claude 9f8e · alpha is held: crash_loop and missing its folder");
  expect(client.needText(need("w-two", { reason: null, folder_missing: true, stale: "folder_missing", boots_held: 0 }), withoutWorkers))
    .toBe("claude 9f8e · alpha is missing its folder");
  // Before the hold fields existed a need carried none; the sentence still reads.
  expect(client.needText(need("w-one", undefined), withoutWorkers)).toBe("claude 1a2b · alpha is held");
});
