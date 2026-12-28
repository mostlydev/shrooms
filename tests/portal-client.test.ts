import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { expect, test, vi } from "vitest";
import { resolveChatRecipients } from "../src/cli/chat-format.js";
import type { RoomMember } from "../src/types.js";

interface Member { id: string; harness?: string; display_name?: string | null; state?: string; worker_id?: string | null }
interface Room { id: string; name: string; agents: Member[] }
interface Worker { id: string; harness: string; room_id: string | null; agent_id: string | null; hold_reason?: string | null }
interface Need {
  id: string; kind: string; room_id: string | null; subject_id: string; summary: string;
  hold?: { reason: string | null; folder_missing: boolean; stale: string | null; boots_held: number };
}
interface State { rooms: Map<string, Room>; workers: Map<string, Worker> }
interface StreamState {
  launch: string | null; rev: number; portal: unknown; needs: unknown[]; rooms: Map<string, { id: string; name?: string }>;
  sets: Array<{ name: string; members?: unknown[] }>; shared_goals: Array<{ id: string; status?: string }>;
}
interface Client {
  bindComposerSend(
    textarea: { addEventListener(type: "keydown", callback: (event: Record<string, unknown>) => void): void },
    button: { click(): void; disabled: boolean }
  ): void;
  parseChatInput(line: string): Record<string, unknown>;
  resolveChatTargets(selectors: string[], room: Room | null, keepers?: Array<{ alias: string; reachable?: boolean }>): Record<string, unknown>;
  memberMentionName(member: Member, room?: Room | null): string;
  addLeadingMention(text: string, mentionName: string): string;
  portalChatCommands(context: Record<string, unknown>): Array<{ name: string; usage: string; description: string }>;
  getChatCompletions(draft: { line: string; cursor: number }, context: Record<string, unknown>): Array<{
    label: string; description: string; kind: string; agentId?: string; draft: { line: string; cursor: number };
  }>;
  memberLabel(member: Member | string, room?: Room | null): string;
  memberLabelAcrossRooms(member: Member | string, room?: Room | null): string;
  memberDetail(member: Member | string): string;
  workerLabel(worker: Worker, state: State): string;
  workerLabelAcrossRooms(worker: Worker, state: State): string;
  needText(need: Need, state: State): string;
  emptyState(): StreamState;
  applySnapshot(state: StreamState, snapshot: Record<string, unknown>): void;
  applyEvent(state: StreamState, envelope: Record<string, unknown> | null): "reset" | "stale" | "applied";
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

test("composer keyboard sends share the button path and leave newline, IME, and handled keys alone", () => {
  let onKey!: (event: Record<string, unknown>) => void;
  const button = { click: vi.fn(), disabled: false };
  client.bindComposerSend({ addEventListener: (_, fn) => { onKey = fn; } }, button);
  const press = (init: Record<string, unknown> = {}) => {
    const preventDefault = vi.fn();
    onKey({ key: "Enter", ...init, preventDefault });
    return preventDefault;
  };
  for (const modifiers of [{}, { metaKey: true }, { ctrlKey: true }]) {
    expect(press(modifiers)).toHaveBeenCalledOnce();
  }
  expect(button.click).toHaveBeenCalledTimes(3);
  for (const event of [{ shiftKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 },
    { defaultPrevented: true }, { key: "a" }]) {
    expect(press(event)).not.toHaveBeenCalled();
  }
  expect(press({ repeat: true })).toHaveBeenCalledOnce();
  button.disabled = true;
  expect(press()).toHaveBeenCalledOnce();
  expect(button.click).toHaveBeenCalledTimes(3);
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

test("the harness comes from the id, so an object and a bare id name the same member alike", () => {
  // The model reports Antigravity members with harness "antigravity" and ids that start with "agy".
  const here: Room = { id: "room-alpha", name: "alpha", agents: [
    { id: "agy:1111aaaa", harness: "antigravity" }, { id: "agy:2222bbbb", harness: "antigravity" }
  ] };
  expect(here.agents.map(member => client.memberLabel(member, here))).toEqual(["agy 1111", "agy 2222"]);
  // As a message's sender or a need's subject only the id is known.
  expect(client.memberLabel("agy:1111aaaa", here)).toBe("agy 1111");
  expect(client.memberLabelAcrossRooms("agy:2222bbbb", here)).toBe("agy 2222 · alpha");
  // A sender who has left is still told apart from the two who are present.
  expect(client.memberLabel("agy:3333cccc", here)).toBe("agy 3333");
  const alone: Room = { id: "room-beta", name: "beta", agents: [{ id: "agy:1111aaaa", harness: "antigravity" }] };
  expect(client.memberLabel(alone.agents[0]!, alone)).toBe("agy");
});

test("a declared harness is used only for an id with no harness part", () => {
  expect(client.memberLabel({ id: "solo", harness: "antigravity" }, null)).toBe("agy");
  expect(client.memberLabel("solo", null)).toBe("solo");
  expect(client.memberLabel({ id: "" }, null)).toBe("");
});

test("a person is named by username alone, whatever follows it in the id", () => {
  const here = room("alpha", "claude:1a2b3c4d");
  expect(client.memberLabel("human:operator:chat:1234abcd", here)).toBe("operator");
  expect(client.memberLabelAcrossRooms({ id: "human:operator:chat:1234abcd" }, here)).toBe("operator · alpha");
  expect(client.memberDetail("human:operator:chat:1234abcd")).toBe("human:operator:chat:1234abcd");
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

test("the portal's own build and menu arrive with the snapshot and follow the stream", () => {
  const live = client.emptyState();
  expect(live.portal).toBeNull();
  const running = { build: { id: "one", label: "1.0 · aaaaaaa" }, disk_build: null, menu: [] };
  client.applySnapshot(live, { launch: "launch-1", rev: 10, portal: running });
  expect(live.portal).toEqual(running);
  const newer = { ...running, disk_build: { id: "two", label: "1.0 · bbbbbbb" }, menu: [{ action: "portal.restart", args: { build: "two" } }] };
  expect(client.applyEvent(live, { launch: "launch-1", rev: 11, kind: "portal", payload: newer })).toBe("applied");
  expect(live.portal).toEqual(newer);
  // A portal that says nothing about itself leaves nothing behind.
  client.applySnapshot(live, { launch: "launch-2", rev: 1 });
  expect(live.portal).toBeNull();
});

test("sets and shared goals follow the stream: replaced whole, added, and removed", () => {
  const live = client.emptyState();
  client.applySnapshot(live, { launch: "launch-1", rev: 10,
    sets: [{ name: "one", members: [] }, { name: "two", members: [] }],
    shared_goals: [{ id: "SG1", status: "open" }] });
  expect(client.applyEvent(live, { launch: "launch-1", rev: 11, kind: "set", payload: { name: "one", members: ["m"] } })).toBe("applied");
  expect(client.applyEvent(live, { launch: "launch-1", rev: 12, kind: "set", payload: { name: "three", members: [] } })).toBe("applied");
  expect(client.applyEvent(live, { launch: "launch-1", rev: 13, kind: "removed", payload: { kind: "set", id: "two" } })).toBe("applied");
  expect(live.sets).toEqual([{ name: "one", members: ["m"] }, { name: "three", members: [] }]);
  expect(client.applyEvent(live, { launch: "launch-1", rev: 14, kind: "shared_goal", payload: { id: "SG1", status: "done" } })).toBe("applied");
  expect(client.applyEvent(live, { launch: "launch-1", rev: 15, kind: "shared_goal", payload: { id: "SG2", status: "open" } })).toBe("applied");
  expect(live.shared_goals).toEqual([{ id: "SG1", status: "done" }, { id: "SG2", status: "open" }]);
  expect(client.applyEvent(live, { launch: "launch-1", rev: 16, kind: "removed", payload: { kind: "shared_goal", id: "SG1" } })).toBe("applied");
  expect(live.shared_goals).toEqual([{ id: "SG2", status: "open" }]);
  expect(live.rev).toBe(16);
});

test("a frame read before a reset cannot roll the state back after the snapshot is loaded again", () => {
  const live = client.emptyState();
  client.applySnapshot(live, { launch: "launch-1", rev: 5, rooms: [{ id: "r1", name: "old" }] });
  expect(client.applyEvent(live, { launch: "launch-1", rev: 5, kind: "reset", payload: null })).toBe("reset");
  // The theme loads the snapshot again; it is ahead of frames still sitting in the read buffer.
  client.applySnapshot(live, { launch: "launch-1", rev: 9, rooms: [{ id: "r1", name: "new" }] });
  expect(client.applyEvent(live, { launch: "launch-1", rev: 7, kind: "room", payload: { id: "r1", name: "older" } })).toBe("stale");
  expect(client.applyEvent(live, { launch: "launch-1", rev: 9, kind: "removed", payload: { kind: "room", id: "r1" } })).toBe("stale");
  expect(live.rooms.get("r1")).toEqual({ id: "r1", name: "new" });
  expect(live.rev).toBe(9);
  expect(client.applyEvent(live, { launch: "launch-1", rev: 10, kind: "room", payload: { id: "r1", name: "newest" } })).toBe("applied");
  expect(live.rooms.get("r1")?.name).toBe("newest");
  // A frame from another launch of the portal means the state is no longer comparable.
  expect(client.applyEvent(live, { launch: "launch-2", rev: 1, kind: "room", payload: { id: "r1", name: "other" } })).toBe("reset");
  expect(live.rooms.get("r1")?.name).toBe("newest");
});

test("a need of a kind this client does not know still names a room member's worker by label", () => {
  const here: Room = { id: "room-alpha", name: "alpha", agents: [{ id: "codex:5e6f7a8b", harness: "codex", worker_id: "w-codex" }] };
  const all = state([here]);
  const need = (subject: string, summary: string): Need =>
    ({ id: `long_tool:${subject}`, kind: "long_tool", room_id: here.id, subject_id: subject, summary });
  expect(client.needText(need("w-codex", "w-codex has run a tool for 48m"), all)).toBe("codex · alpha has run a tool for 48m");
  // Not a member's worker, or a sentence that does not open with the id: left as sent.
  expect(client.needText(need("w-other", "w-other has run a tool for 48m"), all)).toBe("w-other has run a tool for 48m");
  expect(client.needText(need("w-codex", "A tool has run for 48m"), all)).toBe("A tool has run for 48m");
});

// ── Actions and keeper conversations ─────────────────────────────────────

interface ActAnswer { ok: boolean; code?: string; message?: string; result?: unknown; request_id: string; retry?: boolean }
interface ActionClient {
  connect(handlers: { onChange?: (state: unknown) => void; onStatus?: (status: { phase: string }) => void }): {
    stop(): void; loadKeeperMessages(alias: string, limit?: number): Promise<unknown[]>; keeperMessages(alias: string): unknown[];
    closeKeeperMessages(alias: string): void;
    state: unknown;
  };
  actions(): Array<{ name: string; confirm: boolean }>;
  act(name: string, args: unknown, options?: { confirmed?: boolean; requestId?: string; signal?: AbortSignal; durable?: boolean }): Promise<ActAnswer>;
  reserveAction(name: string, args: unknown, options?: { confirmed?: boolean; durable?: boolean }): string | null;
  dismissRetry(requestId: string): void;
  readOffer(meta: unknown): Array<{ name: string; confirm: boolean }>;
  emptyState(): { rev: number; launch: string | null; keeper_messages: Map<string, Array<{ seq: number }>> };
  applySnapshot(state: unknown, snapshot: unknown): void;
  applyEvent(state: unknown, envelope: unknown): string;
}

const META = {
  api: 1,
  theme: { name: "fixture", uses: { data: [], actions: ["room.message"] }, optional: { data: [], actions: ["worker.restart", "worker.remove"] } },
  catalogue: { data: [], actions: [
    { name: "room.message", confirm: false }, { name: "keeper.message", confirm: false }, { name: "worker.restart", confirm: true }
  ] }
};

interface ConnectedOptions {
  confirm?: (message: string) => boolean;
  token?: string | null;
  meta?: unknown;
  onPost?: (url: string, init: { headers: Record<string, string>; body: string; signal?: AbortSignal }) => unknown;
  /** Answers each snapshot read; the default has no rooms or keepers. */
  snapshot?: () => unknown;
  /** Answers each read of a keeper's history, at once or later. */
  history?: (url: string) => unknown;
  /** Receives each page load the client asks for, and what it stores for the next page. */
  replaced?: string[];
  stored?: Record<string, string>;
  handoff?: () => unknown;
}

const DESK = { alias: "desk", harness: "claude" };
const HISTORY = { api: 1, alias: "desk", messages: [
  { seq: 1, alias: "desk", direction: "question", body: "first" }, { seq: 2, alias: "desk", direction: "reply", body: "second" }
] };

function connected(options: ConnectedOptions = {}) {
  const clock = { now: 1_000_000 };
  const waiting: Array<(chunk: { done: boolean; value?: Uint8Array }) => void> = [];
  const frames: Uint8Array[] = [];
  const posts: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const gets: string[] = [];
  const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const sandbox: Record<string, unknown> = {
    sessionStorage: { getItem: () => options.token === undefined ? "fixture-token" : options.token,
      setItem: (key: string, value: string) => { if (options.stored) options.stored[key] = value; } },
    location: { replace: (url: string) => { options.replaced?.push(url); } },
    confirm: options.confirm,
    crypto: { getRandomValues: (bytes: Uint8Array) => { for (let i = 0; i < bytes.length; i++) bytes[i] = (posts.length * 16 + i) % 256; return bytes; } },
    setTimeout: () => 0, URLSearchParams, TextDecoder, encodeURIComponent,
    Date: { now: () => clock.now },
    fetch: async (url: string, init: { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => {
      if (init.method === "POST") {
        posts.push({ url, headers: init.headers, body: JSON.parse(init.body!) });
        const answer = options.onPost?.(url, { headers: init.headers, body: init.body!, signal: init.signal });
        if (answer instanceof Error) throw answer;
        return answer ?? json(200, { ok: true, result: { delivery_status: "queued" } });
      }
      gets.push(url);
      if (url === "/api/v1/snapshot") return json(200, options.snapshot?.() ?? { api: 1, launch: "launch-1", rev: 3, rooms: [], keepers: [], needs: [] });
      if (url === "/api/v1/meta") return options.meta === null ? json(404, {}) : json(200, options.meta ?? META);
      if (url.startsWith("/api/v1/keepers/")) return json(200, await (options.history?.(url) ?? HISTORY));
      // The stream stays open, and says only what the test feeds it.
      return { ok: true, status: 200, body: { getReader: () => ({
        read: () => new Promise(resolve => {
          const frame = frames.shift();
          if (frame) resolve({ done: false, value: frame });
          else waiting.push(resolve);
        })
      }) } };
    }
  };
  vm.runInNewContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), sandbox);
  const portalClient = sandbox.RoomsPortal as ActionClient;
  const changes: unknown[] = [];
  const portal = portalClient.connect({ onChange: next => changes.push(next), ...(options.handoff ? { handoff: options.handoff } : {}) });
  const feed = (envelope: unknown) => {
    const frame = new TextEncoder().encode("data: " + JSON.stringify(envelope) + "\n\n");
    const reader = waiting.shift();
    if (reader) reader({ done: false, value: frame });
    else frames.push(frame);
  };
  return { client: portalClient, portal, posts, gets, json, clock, feed, changes, settle: () => new Promise(resolve => setImmediate(resolve)) };
}

test("offers only actions that the portal lists and the theme declared, with their confirm flag", async () => {
  const f = connected();
  expect(f.client.actions()).toEqual([]);
  await f.settle();
  expect(f.client.actions()).toEqual([{ name: "room.message", confirm: false }, { name: "worker.restart", confirm: true }]);
  // Declared but not listed (worker.remove) and listed but not declared (keeper.message) are both left out.
  expect(f.client.readOffer({ catalogue: { actions: [] }, theme: META.theme })).toEqual([]);
  expect(f.client.readOffer({})).toEqual([]);
  f.portal.stop();
});

test("an older portal with no description of itself offers no actions and still connects", async () => {
  const f = connected({ meta: null });
  await f.settle();
  expect(f.client.actions()).toEqual([]);
  expect(await f.client.act("room.message", { room_id: "r", body: "hello" })).toMatchObject({ ok: false, code: "not_offered" });
  expect(f.posts).toEqual([]);
  f.portal.stop();
});

test("sends an action in the pinned envelope and returns the portal's answer with the request id", async () => {
  const f = connected();
  await f.settle();
  const answer = await f.client.act("room.message", { room_id: "room-1", body: "hello" });
  expect(answer).toMatchObject({ ok: true, result: { delivery_status: "queued" } });
  expect(f.posts).toHaveLength(1);
  expect(f.posts[0]).toMatchObject({
    url: "/api/v1/actions/room.message",
    headers: { "X-Portal-Token": "fixture-token", "Content-Type": "application/json" },
    body: { request_id: answer.request_id, args: { room_id: "room-1", body: "hello" } }
  });
  expect(f.posts[0]!.body).not.toHaveProperty("confirmed");
  expect(answer.request_id).toMatch(/^[0-9a-f]{32}$/);
  // A new intent gets a new id.
  expect((await f.client.act("room.message", { room_id: "room-1", body: "again" })).request_id).not.toBe(answer.request_id);
  f.portal.stop();
});

test("never sends an action that is not offered, that needs confirmation, or without a token", async () => {
  const f = connected();
  await f.settle();
  expect(await f.client.act("keeper.message", { alias: "desk", body: "hi" })).toMatchObject({ ok: false, code: "not_offered" });
  expect(await f.client.act("worker.restart", { worker_id: "w1" })).toMatchObject({ ok: false, code: "confirmation_required" });
  expect(f.posts).toEqual([]);
  expect(await f.client.act("worker.restart", { worker_id: "w1" }, { confirmed: true })).toMatchObject({ ok: true });
  expect(f.posts[0]!.body).toMatchObject({ args: { worker_id: "w1" }, confirmed: true });
  f.portal.stop();

  const signedOut = connected({ token: null });
  await signedOut.settle();
  expect(await signedOut.client.act("room.message", { room_id: "r", body: "x" })).toMatchObject({ ok: false, code: "no_token" });
  expect(signedOut.posts).toEqual([]);
});

test("a refusal is returned, not thrown, and a failed connection can be retried under the same request id", async () => {
  let attempt = 0;
  const f = connected({ onPost: () => {
    attempt += 1;
    if (attempt === 1) return new Error("connection lost");
    if (attempt === 2) return { ok: false, status: 409, json: async () => ({ ok: false, code: "room_closed", message: "The room is closed." }) };
    return { ok: false, status: 502, json: async () => { throw new Error("not json"); } };
  } });
  await f.settle();
  const lost = await f.client.act("room.message", { room_id: "room-1", body: "hello" });
  expect(lost).toMatchObject({ ok: false, code: "unreachable", retry: true });
  const refused = await f.client.act("room.message", { room_id: "room-1", body: "hello" }, { requestId: lost.request_id });
  expect(refused).toMatchObject({ ok: false, code: "room_closed", message: "The room is closed.", request_id: lost.request_id });
  expect(refused).not.toHaveProperty("retry");
  expect(f.posts.map(post => post.body.request_id)).toEqual([lost.request_id, lost.request_id]);
  f.portal.stop();
});

const HELLO = { room_id: "room-1", body: "hello" };
const lostOnce = () => {
  let attempt = 0;
  return () => { attempt += 1; return attempt === 1 ? new Error("connection lost") : undefined; };
};

test("a retry that comes too late is refused without a second request", async () => {
  const f = connected({ onPost: lostOnce() });
  await f.settle();
  const lost = await f.client.act("room.message", HELLO);
  expect(lost).toMatchObject({ code: "unreachable", retry: true });
  f.clock.now += 46_000;
  const late = await f.client.act("room.message", HELLO, { requestId: lost.request_id });
  expect(late).toMatchObject({ ok: false, code: "retry_expired", request_id: lost.request_id });
  expect(late).not.toHaveProperty("retry");
  expect(f.posts).toHaveLength(1);
  f.portal.stop();
});

test("a retry inside the window is sent once more, and the window runs from the first attempt", async () => {
  const f = connected({ onPost: () => new Error("connection lost") });
  await f.settle();
  const lost = await f.client.act("room.message", HELLO);
  f.clock.now += 30_000;
  expect(await f.client.act("room.message", HELLO, { requestId: lost.request_id })).toMatchObject({ code: "unreachable", retry: true });
  f.clock.now += 30_000;
  expect(await f.client.act("room.message", HELLO, { requestId: lost.request_id })).toMatchObject({ code: "retry_expired" });
  expect(f.posts).toHaveLength(2);
  f.portal.stop();
});

test("a retry is refused for an id this connection did not issue, or for another action or other arguments", async () => {
  const f = connected({ onPost: () => new Error("connection lost") });
  await f.settle();
  const lost = await f.client.act("room.message", HELLO);
  expect(await f.client.act("room.message", HELLO, { requestId: "0123456789abcdef0123456789abcdef" })).toMatchObject({ code: "retry_expired" });
  expect(await f.client.act("room.message", { room_id: "room-2", body: "hello" }, { requestId: lost.request_id })).toMatchObject({ code: "retry_expired" });
  expect(await f.client.act("worker.restart", HELLO, { requestId: lost.request_id, confirmed: true })).toMatchObject({ code: "retry_expired" });
  expect(f.posts).toHaveLength(1);
  f.portal.stop();
});

test("a retry does not survive a new connection or another launch of the portal", async () => {
  const f = connected({ onPost: () => new Error("connection lost") });
  await f.settle();
  const before = await f.client.act("room.message", HELLO);
  f.portal.stop();
  const again = f.client.connect({});
  await f.settle();
  expect(await f.client.act("room.message", HELLO, { requestId: before.request_id })).toMatchObject({ code: "retry_expired" });
  again.stop();

  let launch = "launch-1";
  const g = connected({
    onPost: () => new Error("connection lost"),
    snapshot: () => ({ api: 1, launch, rev: 3, rooms: [], keepers: [], needs: [] })
  });
  await g.settle();
  const lost = await g.client.act("room.message", HELLO);
  launch = "launch-2";
  g.feed({ api: 1, launch: "launch-2", rev: 1, kind: "needs", payload: [] });
  await g.settle();
  await g.settle();
  expect(await g.client.act("room.message", HELLO, { requestId: lost.request_id })).toMatchObject({ code: "retry_expired" });
  expect(g.posts).toHaveLength(1);
  g.portal.stop();
});

test("a portal that comes back on another build loads its page again, keeping the operator's view", async () => {
  const meta = { ...META, build: { id: "one" } };
  let launch = "launch-1";
  const replaced: string[] = [];
  const stored: Record<string, string> = {};
  const f = connected({ meta, replaced, stored, handoff: () => ({ roomId: "room-a", draft: "half a thought" }),
    snapshot: () => ({ api: 1, launch, rev: 3, rooms: [], keepers: [], needs: [] }) });
  await f.settle();

  // Restarted on the same build: a new launch, so the snapshot is read again and the page stays.
  launch = "launch-2";
  f.feed({ api: 1, launch: "launch-2", rev: 1, kind: "needs", payload: [] });
  await f.settle();
  await f.settle();
  expect(replaced).toEqual([]);
  expect(f.gets.filter(url => url === "/api/v1/snapshot")).toHaveLength(2);

  // Restarted on another build: the page this code came from is out of date.
  meta.build = { id: "two" };
  launch = "launch-3";
  f.feed({ api: 1, launch: "launch-3", rev: 1, kind: "needs", payload: [] });
  await f.settle();
  await f.settle();
  expect(replaced).toEqual(["/"]);
  expect(Object.values(stored).map(value => JSON.parse(value))).toEqual([expect.objectContaining({ roomId: "room-a", draft: "half a thought" })]);
  f.portal.stop();

  // A portal that reports no build never causes a reload.
  const quiet: string[] = [];
  let other = "launch-1";
  const g = connected({ replaced: quiet, snapshot: () => ({ api: 1, launch: other, rev: 3, rooms: [], keepers: [], needs: [] }) });
  await g.settle();
  other = "launch-2";
  g.feed({ api: 1, launch: "launch-2", rev: 1, kind: "needs", payload: [] });
  await g.settle();
  await g.settle();
  expect(quiet).toEqual([]);
  g.portal.stop();
});

test("an answer that cannot be read is uncertain, not a refusal, whatever its status", async () => {
  const unreadable = (status: number) => ({ ok: status < 300, status, json: async () => { throw new Error("not json"); } });
  let attempt = 0;
  const f = connected({ onPost: () => {
    attempt += 1;
    if (attempt === 1) return unreadable(200);
    if (attempt === 2) return unreadable(502);
    if (attempt === 3) return { ok: true, status: 200, json: async () => ({ result: {} }) };
    return undefined;
  } });
  await f.settle();
  const first = await f.client.act("room.message", HELLO);
  expect(first).toMatchObject({ ok: false, code: "uncertain", retry: true });
  const retry = { requestId: first.request_id };
  expect(await f.client.act("room.message", HELLO, retry)).toMatchObject({ ok: false, code: "uncertain", retry: true });
  expect(await f.client.act("room.message", HELLO, retry)).toMatchObject({ ok: false, code: "uncertain", retry: true });
  expect(await f.client.act("room.message", HELLO, retry)).toMatchObject({ ok: true, request_id: first.request_id });
  expect(f.posts.map(post => post.body.request_id)).toEqual(Array(4).fill(first.request_id));
  // The intent is settled, so its id is spent.
  expect(await f.client.act("room.message", HELLO, retry)).toMatchObject({ code: "retry_expired" });
  expect(f.posts).toHaveLength(4);
  f.portal.stop();
});

test("a keeper's conversation is read by alias, follows the stream by sequence, and holds no duplicates", async () => {
  const f = connected();
  await f.settle();
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  expect((await f.portal.loadKeeperMessages("desk", 20)).map(message => (message as { seq: number }).seq)).toEqual([1, 2]);
  expect(f.gets).toContain("/api/v1/keepers/desk/messages?limit=20");

  const live = f.client.emptyState();
  f.client.applySnapshot(live, { launch: "launch-1", rev: 3 });
  const event = (rev: number, seq: number, alias = "desk") =>
    ({ launch: "launch-1", rev, kind: "keeper_message", payload: { alias, message: { seq, alias, direction: "reply", body: "text " + seq } } });
  expect(f.client.applyEvent(live, event(4, 2))).toBe("applied");
  expect(f.client.applyEvent(live, event(5, 1))).toBe("applied");
  expect(f.client.applyEvent(live, event(6, 2))).toBe("applied");
  expect(f.client.applyEvent(live, event(7, 9, "other"))).toBe("applied");
  expect(live.keeper_messages.get("desk")!.map(message => message.seq)).toEqual([1, 2]);
  expect(live.keeper_messages.get("other")!.map(message => message.seq)).toEqual([9]);
  f.portal.stop();
});

const seqs = (messages: unknown[]) => messages.map(message => (message as { seq: number }).seq);
const withDesk = (launch = "launch-1", keeper: unknown = DESK) => ({ api: 1, launch, rev: 3, rooms: [], keepers: [keeper], needs: [] });
const said = (rev: number, seq: number, extra: Record<string, unknown> = {}) =>
  ({ launch: "launch-1", rev, kind: "keeper_message", payload: { alias: "desk", message: { seq, alias: "desk", direction: "reply", body: "text " + seq, ...extra } } });

test("a removed keeper's conversation is not handed to the next keeper under that alias", async () => {
  let history: unknown = HISTORY;
  const f = connected({ snapshot: () => withDesk(), history: () => history });
  await f.settle();
  expect(seqs(await f.portal.loadKeeperMessages("desk"))).toEqual([1, 2]);

  f.client.applyEvent(f.portal.state, { launch: "launch-1", rev: 4, kind: "removed", payload: { kind: "keeper", id: "desk" } });
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  f.client.applyEvent(f.portal.state, { launch: "launch-1", rev: 5, kind: "keeper", payload: DESK });
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  history = { api: 1, alias: "desk", messages: [] };
  expect(await f.portal.loadKeeperMessages("desk")).toEqual([]);
  f.portal.stop();
});

test("after a reset an empty history replaces the conversation that was held", async () => {
  let launch = "launch-1";
  let history: unknown = HISTORY;
  const f = connected({ snapshot: () => withDesk(launch), history: () => history });
  await f.settle();
  await f.portal.loadKeeperMessages("desk");
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([1, 2]);

  launch = "launch-2";
  history = { api: 1, alias: "desk", messages: [] };
  f.feed({ api: 1, launch: "launch-2", rev: 1, kind: "needs", payload: [] });
  await f.settle();
  await f.settle();
  expect(f.gets.filter(url => url.startsWith("/api/v1/keepers/desk/"))).toHaveLength(2);
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  f.portal.stop();
});

test("a history read replaces what was held and keeps only what arrived while it was under way", async () => {
  let answer: (body: unknown) => void = () => {};
  let deferred = false;
  const f = connected({
    snapshot: () => withDesk(),
    history: () => deferred ? new Promise(resolve => { answer = resolve; }) : HISTORY
  });
  await f.settle();
  f.client.applyEvent(f.portal.state, said(4, 7));
  await f.portal.loadKeeperMessages("desk");
  // Held before the read began and absent from the history: gone.
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([1, 2]);

  deferred = true;
  const reading = f.portal.loadKeeperMessages("desk");
  expect(f.portal.loadKeeperMessages("desk")).toBe(reading);
  await f.settle();
  f.client.applyEvent(f.portal.state, said(5, 4));
  answer({ api: 1, alias: "desk", messages: [{ seq: 2, alias: "desk", body: "second" }, { seq: 3, alias: "desk", body: "third" }] });
  expect(seqs(await reading)).toEqual([2, 3, 4]);
  f.portal.stop();
});

test("a history read that the keeper's removal overtook comes to nothing", async () => {
  let answer: (body: unknown) => void = () => {};
  const f = connected({ snapshot: () => withDesk(), history: () => new Promise(resolve => { answer = resolve; }) });
  await f.settle();
  const reading = f.portal.loadKeeperMessages("desk");
  await f.settle();
  f.client.applyEvent(f.portal.state, { launch: "launch-1", rev: 4, kind: "removed", payload: { kind: "keeper", id: "desk" } });
  f.client.applyEvent(f.portal.state, { launch: "launch-1", rev: 5, kind: "keeper", payload: DESK });
  answer(HISTORY);
  expect(await reading).toEqual([]);
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  f.portal.stop();
});

test("when the portal marks inboxes, a change of inbox under one alias starts a new conversation", async () => {
  const f = connected({
    snapshot: () => withDesk("launch-1", { ...DESK, inbox: "inbox-a" }),
    history: () => ({ api: 1, alias: "desk", inbox: "inbox-b", messages: [
      { seq: 1, alias: "desk", inbox: "inbox-a", body: "old" }, { seq: 2, alias: "desk", inbox: "inbox-b", body: "new" }
    ] })
  });
  await f.settle();
  f.client.applyEvent(f.portal.state, said(4, 1, { inbox: "inbox-a" }));
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([1]);

  // The same inbox reported again keeps the conversation; another inbox drops it.
  f.client.applyEvent(f.portal.state, { launch: "launch-1", rev: 5, kind: "keeper", payload: { ...DESK, inbox: "inbox-a" } });
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([1]);
  f.client.applyEvent(f.portal.state, { launch: "launch-1", rev: 6, kind: "keeper", payload: { ...DESK, inbox: "inbox-b" } });
  expect(f.portal.keeperMessages("desk")).toEqual([]);

  // A late message for the old inbox is not shown under the new one.
  f.client.applyEvent(f.portal.state, said(7, 5, { inbox: "inbox-a" }));
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  expect(seqs(await f.portal.loadKeeperMessages("desk"))).toEqual([2]);
  f.portal.stop();
});

const inbox = (token: string | null, seq: number) =>
  ({ api: 1, alias: "desk", inbox: token, messages: token ? [{ seq, alias: "desk", inbox: token, body: "from " + token }] : [] });
const keeperFrame = (rev: number, token: string | null) =>
  ({ api: 1, launch: "launch-1", rev, kind: "keeper", payload: { ...DESK, inbox: token } });
const historyReads = (gets: string[]) => gets.filter(url => url.startsWith("/api/v1/keepers/desk/")).length;

test("a history that ran ahead of the stream is not shown under the old inbox, and is read again when the stream catches up", async () => {
  const f = connected({ snapshot: () => withDesk("launch-1", { ...DESK, inbox: "inbox-a" }), history: () => inbox("inbox-b", 2) });
  await f.settle();
  // The portal already answers for inbox B while this client still knows inbox A.
  expect(await f.portal.loadKeeperMessages("desk")).toEqual([]);
  expect(f.portal.keeperMessages("desk")).toEqual([]);

  f.feed(keeperFrame(4, "inbox-b"));
  await f.settle();
  await f.settle();
  expect(historyReads(f.gets)).toBe(2);
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([2]);
  f.portal.stop();
});

test("a history for the old inbox that the stream overtook is discarded and the open thread is read for the new inbox", async () => {
  const answers: Array<(body: unknown) => void> = [];
  const f = connected({
    snapshot: () => withDesk("launch-1", { ...DESK, inbox: "inbox-a" }),
    history: () => new Promise(resolve => { answers.push(resolve); })
  });
  await f.settle();
  const reading = f.portal.loadKeeperMessages("desk");
  await f.settle();
  f.feed(keeperFrame(4, "inbox-b"));
  f.feed(said(5, 3, { inbox: "inbox-b" }));
  f.feed(said(6, 9, { inbox: "inbox-a" }));
  await f.settle();
  expect(answers).toHaveLength(2);
  answers[0](inbox("inbox-a", 1));
  // The overtaken read hands back what is held now, which is only B's arrival.
  expect(seqs(await reading)).toEqual([3]);
  answers[1](inbox("inbox-b", 2));
  await f.settle();
  // B's history and B's arrival; nothing of A's, neither its history nor its late message.
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([2, 3]);
  f.portal.stop();
});

test("a portal that marks nothing is taken as it comes, and a keeper marked null is an unmarked keeper", async () => {
  const f = connected({ snapshot: () => withDesk("launch-1", { ...DESK, inbox: null }), history: () => HISTORY });
  await f.settle();
  expect(seqs(await f.portal.loadKeeperMessages("desk"))).toEqual([1, 2]);
  f.feed(keeperFrame(4, null));
  f.feed(said(5, 3));
  await f.settle();
  expect(historyReads(f.gets)).toBe(1);
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([1, 2, 3]);
  f.portal.stop();
});

test("a history marked null means no keeper holds the alias: nothing is shown, arrivals included", async () => {
  let answer: (body: unknown) => void = () => {};
  const f = connected({
    snapshot: () => withDesk("launch-1", { ...DESK, inbox: "inbox-a" }),
    history: () => new Promise(resolve => { answer = resolve; })
  });
  await f.settle();
  const reading = f.portal.loadKeeperMessages("desk");
  await f.settle();
  f.client.applyEvent(f.portal.state, said(4, 5, { inbox: "inbox-a" }));
  answer({ api: 1, alias: "desk", inbox: null, messages: [{ seq: 1, alias: "desk", body: "stray" }] });
  expect(await reading).toEqual([]);
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  f.portal.stop();
});

test("a marked history or message is not shown while no keeper is registered under the alias", async () => {
  const f = connected({ history: () => inbox("inbox-b", 2) });
  await f.settle();
  // Removed, and the new registration has not arrived on the stream yet.
  expect(await f.portal.loadKeeperMessages("desk")).toEqual([]);
  f.feed(said(4, 3, { inbox: "inbox-b" }));
  await f.settle();
  expect(f.portal.keeperMessages("desk")).toEqual([]);

  f.feed(keeperFrame(5, "inbox-b"));
  await f.settle();
  await f.settle();
  expect(historyReads(f.gets)).toBe(2);
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([2]);
  // An unmarked message under a marked keeper is not taken either.
  f.feed(said(6, 4));
  f.feed(said(7, 5, { inbox: "inbox-b" }));
  await f.settle();
  expect(seqs(f.portal.keeperMessages("desk"))).toEqual([2, 5]);
  f.portal.stop();
});

test("an open thread is read again after its keeper is replaced or the stream resets, and a closed one is not", async () => {
  let launch = "launch-1";
  let history: unknown = HISTORY;
  const f = connected({ snapshot: () => withDesk(launch), history: () => history });
  await f.settle();
  await f.portal.loadKeeperMessages("desk");

  // Removed and registered again: nothing is held, and the thread is still open.
  history = { api: 1, alias: "desk", messages: [{ seq: 1, alias: "desk", body: "a new keeper" }] };
  f.feed({ api: 1, launch: "launch-1", rev: 4, kind: "removed", payload: { kind: "keeper", id: "desk" } });
  await f.settle();
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  expect(historyReads(f.gets)).toBe(1);
  f.feed({ api: 1, launch: "launch-1", rev: 5, kind: "keeper", payload: DESK });
  await f.settle();
  await f.settle();
  expect(historyReads(f.gets)).toBe(2);
  expect(f.portal.keeperMessages("desk")).toEqual([{ seq: 1, alias: "desk", body: "a new keeper" }]);

  f.portal.closeKeeperMessages("desk");
  expect(f.portal.keeperMessages("desk")).toEqual([]);
  launch = "launch-2";
  f.feed({ api: 1, launch: "launch-2", rev: 1, kind: "needs", payload: [] });
  await f.settle();
  await f.settle();
  f.feed({ api: 1, launch: "launch-2", rev: 4, kind: "keeper_message", payload: { alias: "desk", message: { seq: 2, alias: "desk", body: "later" } } });
  await f.settle();
  expect(historyReads(f.gets)).toBe(2);
  f.portal.stop();
});

test("theme switching blocks work in flight, carries bounded handoff once, and reloads other tabs on theme change", async () => {
  const storage = new Map<string, string>([["rooms.portal.token", "fixture-token"]]);
  const replaced: string[] = [];
  let activeMeta = {
    api: 1,
    catalogue: META.catalogue,
    theme: { name: "orrery", uses: { actions: ["room.message"] }, optional: { actions: [] } },
    themes: [{ name: "orrery", title: "Orrery" }, { name: "lens", title: "Lens" }]
  };
  let closeStream: () => void = () => {};
  let postAction: ((url: string, init: { headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<unknown>) | null = null;
  const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const sandbox: Record<string, unknown> = {
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); }
    },
    location: { replace: (url: string) => { replaced.push(url); } },
    crypto: { getRandomValues: (bytes: Uint8Array) => bytes.fill(7) },
    setTimeout: () => 0,
    URLSearchParams,
    TextDecoder,
    encodeURIComponent,
    Date: { now: () => 1_000_000 },
    fetch: async (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
      if (init.method === "POST") {
        if (postAction) return postAction(url, { headers: init.headers, body: init.body!, signal: (init as { signal?: AbortSignal }).signal });
        return json(200, { ok: true, theme: { name: "lens", title: "Lens" }, changed: true });
      }
      if (url === "/api/v1/snapshot") return json(200, { api: 1, launch: "launch-1", rev: 1, rooms: [], keepers: [], needs: [] });
      if (url === "/api/v1/meta") return json(200, activeMeta);
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () => new Promise(resolve => {
              closeStream = () => resolve({ done: true });
            })
          })
        }
      };
    }
  };
  vm.runInNewContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), sandbox);
  const client = sandbox.RoomsPortal as {
    connect: (h: { onChange?: () => void }) => { stop: () => void };
    themes: () => Array<{ name: string; title: string }>;
    activeTheme: () => string | null;
    act: (name: string, args: unknown, options?: { signal?: AbortSignal; dismissOnAbort?: boolean }) => Promise<{ ok: boolean; code?: string; retry?: boolean; request_id?: string }>;
    dismissRetry: (id?: string) => void;
    busyReason: () => string;
    switchTheme: (name: string, handoff?: Record<string, unknown>) => Promise<{ ok: boolean; code?: string }>;
    takeHandoff: () => Record<string, unknown> | null;
  };
  const conn = client.connect({});
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  expect(client.activeTheme()).toBe("orrery");
  expect(client.themes()).toEqual([{ name: "orrery", title: "Orrery" }, { name: "lens", title: "Lens" }]);

  // Refuses switching while an action is in flight or has an unconfirmed retry.
  let resolveAction: (v: unknown) => void = () => {};
  postAction = () => new Promise(resolve => { resolveAction = resolve; });
  const pending = client.act("room.message", { room_id: "r1", body: "hi" });
  expect(client.busyReason()).toMatch(/current action/);
  expect(await client.switchTheme("lens")).toMatchObject({ ok: false, code: "busy" });
  resolveAction({ ok: false, status: 500, json: async () => { throw new Error("bad json"); } });
  const uncertain = await pending;
  expect(uncertain.code).toBe("uncertain");
  expect(client.busyReason()).toMatch(/unconfirmed action/);
  expect(await client.switchTheme("lens")).toMatchObject({ ok: false, code: "busy" });
  client.dismissRetry(uncertain.request_id);
  expect(client.busyReason()).toBe("");

  // Abortable transport cleanup: aborting a hanging Portal.act with signal + dismissOnAbort
  // clears session.inFlight and busyReason immediately without claiming definitive failure.
  let abortedFetch = false;
  const ac = new AbortController();
  postAction = (_url, init) => new Promise((_resolve, reject) => {
    (init as { signal?: AbortSignal }).signal?.addEventListener("abort", () => {
      abortedFetch = true;
      reject(new Error("aborted"));
    });
  });
  const hung = client.act("room.message", { room_id: "r1", body: "hung" }, { signal: ac.signal, dismissOnAbort: true });
  expect(client.busyReason()).toMatch(/current action/);
  ac.abort();
  const abortedAnswer = await hung;
  expect(abortedFetch).toBe(true);
  expect(abortedAnswer).toMatchObject({ ok: false, code: "unreachable", retry: true });
  expect(client.busyReason()).toBe("");

  // Switching saves a bounded handoff and reloads "/".
  postAction = async () => json(200, { ok: true, changed: true, theme: { name: "lens", title: "Lens" } });
  const longDraft = "x".repeat(5000);
  expect(await client.switchTheme("lens", { roomId: "r1", memberId: "claude:1", draft: longDraft })).toMatchObject({ ok: true });
  expect(replaced).toEqual(["/"]);
  const handoff = client.takeHandoff();
  expect(handoff).toMatchObject({ roomId: "r1", memberId: "claude:1" });
  expect(String(handoff?.draft)).toHaveLength(4096);
  expect(client.takeHandoff()).toBeNull();
  conn.stop();

  // Second tab: SSE stream closes after switch -> checks /api/v1/meta -> reloads "/".
  replaced.length = 0;
  activeMeta = { ...activeMeta, theme: { name: "orrery", uses: { actions: ["room.message"] }, optional: { actions: [] } } };
  const tab2 = client.connect({});
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  activeMeta = { ...activeMeta, theme: { name: "lens", uses: { actions: ["room.message"] }, optional: { actions: [] } } };
  closeStream?.();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  expect(replaced).toEqual(["/"]);
  tab2.stop();

  // Stale tab action receives 409 theme_changed -> reloads "/" cleanly.
  replaced.length = 0;
  activeMeta = { ...activeMeta, theme: { name: "orrery", uses: { actions: ["room.message"] }, optional: { actions: [] } } };
  const tab3 = client.connect({});
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  let sawThemeHeader = "";
  postAction = async (_url, init) => {
    sawThemeHeader = init.headers["X-Portal-Theme"] ?? "";
    return json(409, { ok: false, code: "theme_changed", theme: "lens", message: "The portal switched to another theme." });
  };
  const stale = await client.act("room.message", { room_id: "r1", body: "stale" });
  expect(sawThemeHeader).toBe("orrery");
  expect(stale).toMatchObject({ ok: false, code: "theme_changed" });
  expect(replaced).toEqual(["/"]);
  tab3.stop();
});

test("stale document boot reloads before rendering snapshot, and initiating tab preserves draft when SSE closes before switch response", async () => {
  const mkHarness = (opts: {
    servedTheme?: string;
    docTheme?: string;
    metaTheme: () => string;
    snapshotResponse?: () => unknown;
    onThemePost?: () => Promise<unknown>;
  }) => {
    const storage = new Map<string, string>([["rooms.portal.token", "fixture-token"]]);
    const replaced: string[] = [];
    const gets: string[] = [];
    const posts: string[] = [];
    const changes: unknown[] = [];
    const statuses: Array<{ phase: string; detail: string }> = [];
    let closeStream: () => void = () => {};
    const json = (status: number, body: unknown, hdrs: Record<string, string> = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k: string) => hdrs[k.toLowerCase()] ?? null },
      json: async () => body
    });
    const sandbox: Record<string, unknown> = {
      document: opts.docTheme ? { documentElement: { getAttribute: (k: string) => (k === "data-portal-theme" ? opts.docTheme : null) } } : undefined,
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); }
      },
      location: { replace: (url: string) => { replaced.push(url); } },
      crypto: { getRandomValues: (bytes: Uint8Array) => bytes.fill(3) },
      setTimeout: () => 0,
      URLSearchParams,
      TextDecoder,
      encodeURIComponent,
      Date: { now: () => 1_000_000 },
      fetch: async (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
        if (init.method === "POST") {
          posts.push(url);
          if (url === "/api/v1/theme" && opts.onThemePost) return opts.onThemePost();
          return json(200, { ok: true, result: { delivery_status: "queued" } });
        }
        gets.push(url);
        if (url === "/api/v1/meta") {
          const name = opts.metaTheme();
          return json(200, {
            api: 1,
            catalogue: META.catalogue,
            theme: { name, uses: { actions: ["room.message"] }, optional: { actions: [] } },
            themes: [{ name: "orrery", title: "Orrery" }, { name: "lens", title: "Lens" }]
          }, { "x-portal-theme": name });
        }
        if (url === "/api/v1/snapshot") {
          if (opts.snapshotResponse) return opts.snapshotResponse();
          return json(200, { api: 1, launch: "launch-1", rev: 1, rooms: [], keepers: [], needs: [] }, { "x-portal-theme": opts.metaTheme() });
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (k: string) => (k.toLowerCase() === "x-portal-theme" ? opts.metaTheme() : null) },
          body: {
            getReader: () => ({
              read: () => new Promise(resolve => {
                closeStream = () => resolve({ done: true });
              })
            })
          }
        };
      }
    };
    vm.runInNewContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), sandbox);
    const client = sandbox.RoomsPortal as {
      connect: (h: { theme?: string; onChange?: (s: unknown) => void; onStatus?: (s: { phase: string; detail: string }) => void }) => { stop: () => void };
      act: (name: string, args: unknown) => Promise<{ ok: boolean; code?: string }>;
      switchTheme: (name: string, handoff?: Record<string, unknown>) => Promise<{ ok: boolean; code?: string }>;
      takeHandoff: () => Record<string, unknown> | null;
    };
    const conn = client.connect({
      ...(opts.servedTheme ? { theme: opts.servedTheme } : {}),
      onChange: s => changes.push(s),
      onStatus: s => statuses.push(s)
    });
    return { client, conn, storage, replaced, gets, posts, changes, statuses, json, closeStream: () => closeStream() };
  };

  // 1. Stale Orrery document booting after server switched to Lens reloads immediately, never fetches snapshot/SSE or renders.
  const staleBoot = mkHarness({ docTheme: "orrery", metaTheme: () => "lens" });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  expect(staleBoot.replaced).toEqual(["/"]);
  expect(staleBoot.gets).toEqual(["/api/v1/meta"]);
  expect(staleBoot.changes).toEqual([]);
  staleBoot.conn.stop();

  // 2. Server switches between /api/v1/meta and /api/v1/snapshot -> 409 theme_changed reloads without rendering or status failed.
  const midBoot = mkHarness({
    servedTheme: "orrery",
    metaTheme: () => "orrery",
    snapshotResponse: () => ({
      ok: false,
      status: 409,
      headers: { get: (k: string) => (k.toLowerCase() === "x-portal-theme" ? "lens" : null) },
      json: async () => ({ ok: false, code: "theme_changed", theme: "lens" })
    })
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  expect(midBoot.replaced).toEqual(["/"]);
  expect(midBoot.changes).toEqual([]);
  expect(midBoot.statuses.some(s => s.phase === "failed")).toBe(false);
  midBoot.conn.stop();

  // 3. Initiating tab: server closes SSE BEFORE POST /api/v1/theme resolves -> no early reload, actions refused while switching,
  //    handoff draft is written before reload.
  let active = "orrery";
  let resolveSwitch: (v: unknown) => void = () => {};
  const initTab = mkHarness({
    servedTheme: "orrery",
    metaTheme: () => active,
    onThemePost: () => new Promise(resolve => { resolveSwitch = resolve; })
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const switching = initTab.client.switchTheme("lens", { roomId: "r1", draft: "keep this draft" });
  // Actions cannot start while a theme switch is pending.
  const blockedAction = await initTab.client.act("room.message", { room_id: "r1", body: "blocked" });
  expect(blockedAction).toMatchObject({ ok: false, code: "switching" });
  expect(initTab.posts).toEqual(["/api/v1/theme"]);

  // Server switches and closes SSE before the POST answer arrives.
  active = "lens";
  initTab.closeStream();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  expect(initTab.replaced).toEqual([]);
  expect(initTab.storage.has("rooms.portal.view")).toBe(false);

  // Now the POST answer arrives -> handoff is persisted BEFORE location.replace("/").
  resolveSwitch(initTab.json(200, { ok: true, changed: true, theme: { name: "lens", title: "Lens" } }));
  expect(await switching).toMatchObject({ ok: true });
  expect(initTab.replaced).toEqual(["/"]);
  expect(initTab.client.takeHandoff()).toMatchObject({ roomId: "r1", draft: "keep this draft" });
  initTab.conn.stop();

  // 4. Lost/unreadable POST /api/v1/theme after server committed preserves the one-shot handoff
  //    and keeps SSE reconnect waiting until recovery completes; a refusal without a switch stores nothing.
  active = "orrery";
  let resolveLostSwitch: () => void = () => {};
  const failedSwitch = mkHarness({
    servedTheme: "orrery",
    metaTheme: () => active,
    onThemePost: () => new Promise((_resolve, reject) => {
      resolveLostSwitch = () => reject(new Error("connection reset"));
    })
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const lostPending = failedSwitch.client.switchTheme("lens", { roomId: "r1", draft: "keep this on lost reply" });
  active = "lens";
  failedSwitch.closeStream();
  await new Promise(resolve => setImmediate(resolve));
  expect(failedSwitch.replaced).toEqual([]);
  resolveLostSwitch();
  expect(await lostPending).toMatchObject({ ok: false, code: "unreachable" });
  expect(failedSwitch.replaced).toEqual(["/"]);
  expect(failedSwitch.client.takeHandoff()).toMatchObject({ roomId: "r1", draft: "keep this on lost reply" });
  expect(failedSwitch.client.takeHandoff()).toBeNull();
  failedSwitch.conn.stop();

  active = "orrery";
  const unreadableSwitch = mkHarness({
    servedTheme: "orrery",
    metaTheme: () => active,
    onThemePost: async () => {
      active = "lens";
      return { ok: true, status: 200, json: async () => { throw new Error("truncated body"); } };
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  expect(await unreadableSwitch.client.switchTheme("lens", { roomId: "r1", draft: "keep on bad json" })).toMatchObject({ ok: false, code: "switch_failed" });
  expect(unreadableSwitch.replaced).toEqual(["/"]);
  expect(unreadableSwitch.client.takeHandoff()).toMatchObject({ roomId: "r1", draft: "keep on bad json" });
  expect(unreadableSwitch.client.takeHandoff()).toBeNull();
  unreadableSwitch.conn.stop();

  active = "orrery";
  const refusedSwitch = mkHarness({
    servedTheme: "orrery",
    metaTheme: () => active,
    onThemePost: async () => ({ ok: false, status: 403, json: async () => ({ ok: false, code: "switching_disabled", message: "refused" }) })
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  expect(await refusedSwitch.client.switchTheme("lens", { roomId: "r1", draft: "must not persist" })).toMatchObject({ ok: false, code: "switching_disabled" });
  expect(refusedSwitch.replaced).toEqual([]);
  expect(refusedSwitch.storage.has("rooms.portal.view")).toBe(false);
  refusedSwitch.conn.stop();
});

test("shared chat addressing mirrors tt chat mentions, interrupts, code spans, keeper member-wins, and completions", () => {
  expect(client.parseChatInput("   ")).toEqual({ kind: "empty" });
  expect(client.parseChatInput("hello room")).toEqual({ kind: "send", to: [], body: "hello room", interrupt: false });
  expect(client.parseChatInput("//literal slash")).toEqual({ kind: "send", to: [], body: "/literal slash", interrupt: false });
  expect(client.parseChatInput("@claude @codex check this")).toEqual({ kind: "send", to: ["claude", "codex"], body: "check this", interrupt: false });
  expect(client.parseChatInput("!@codex urgent now")).toEqual({ kind: "send", to: ["codex"], body: "urgent now", interrupt: true });
  expect(client.parseChatInput("/interrupt @everyone wake up")).toEqual({ kind: "send", to: ["everyone"], body: "wake up", interrupt: true });
  expect(client.parseChatInput("/to claude please review")).toEqual({ kind: "send", to: ["claude"], body: "please review", interrupt: false });
  expect(client.parseChatInput("/all hi everyone")).toEqual({ kind: "send", to: [], body: "hi everyone", interrupt: false });
  expect(client.parseChatInput("email user@example.com and `@claude` stay text")).toEqual({
    kind: "send", to: [], body: "email user@example.com and `@claude` stay text", interrupt: false
  });
  expect(client.parseChatInput("@claude@codex hi")).toEqual({ kind: "error", message: "Separate mentions with spaces, like @claude @codex." });
  expect(client.parseChatInput("/go beta")).toEqual({ kind: "command", name: "go", args: "beta" });

  // Member wins over keeper on alias collision; mixed member+keeper refused; @everyone sends room-wide.
  const here = Object.assign(room("alpha", "claude:1111aaaa", "codex:2222bbbb"), { keeper: "desk" });
  const keepers = [{ alias: "desk", reachable: true }, { alias: "codex", reachable: true }, { alias: "spare", reachable: false }];
  expect(client.resolveChatTargets([], here, keepers)).toEqual({ kind: "room", agent_ids: [] });
  expect(client.resolveChatTargets(["everyone"], here, keepers)).toEqual({ kind: "room", agent_ids: [] });
  expect(client.resolveChatTargets(["codex"], here, keepers)).toEqual({ kind: "members", agent_ids: ["codex:2222bbbb"] });
  expect(client.resolveChatTargets(["claude", "codex"], here, keepers)).toEqual({ kind: "members", agent_ids: ["claude:1111aaaa", "codex:2222bbbb"] });
  expect(client.resolveChatTargets(["desk"], here, keepers)).toEqual({ kind: "keeper", alias: "desk" });
  expect(client.resolveChatTargets(["claude", "desk"], here, keepers)).toMatchObject({ error: expect.stringContaining("separately") });
  expect(client.resolveChatTargets(["desk", "spare"], here, keepers)).toMatchObject({ error: expect.stringContaining("one keeper") });
  expect(client.resolveChatTargets(["ghost"], here, keepers)).toMatchObject({ error: expect.stringContaining("@ghost") });

  // Adding leading mentions appends and dedupes instead of replacing.
  expect(client.addLeadingMention("", "claude")).toBe("@claude ");
  expect(client.addLeadingMention("@claude check this", "codex")).toBe("@claude @codex check this");
  expect(client.addLeadingMention("@claude @codex check this", "claude")).toBe("@claude @codex check this");

  // Completions: @ offers unique short member names, non-colliding keepers (room keeper first), and @everyone; skips backticks/emails.
  const ctx = {
    room: Object.assign(here, { blockers: [{ id: "B1", title: "Decide" }] }),
    rooms: [here, room("beta", "grok:3333cccc")],
    archivedRooms: [{ id: "room-old", name: "legacy" }],
    keepers,
    availableActions: new Set(["blocker.answer", "room.invite", "keeper.assign", "room.archive", "room.restore", "member.remove"])
  };
  const atAll = client.getChatCompletions({ line: "@", cursor: 1 }, ctx);
  expect(atAll.map(item => item.label)).toEqual(["@claude", "@codex", "@desk", "@spare", "@everyone"]);
  // Live members drop the redundant "message agent" hint text.
  expect(atAll.filter(item => item.kind === "member").map(item => item.description)).toEqual(["", ""]);
  expect(client.getChatCompletions({ line: "user@c", cursor: 6 }, ctx)).toEqual([]);
  expect(client.getChatCompletions({ line: "`@c", cursor: 3 }, ctx)).toEqual([]);
  expect(client.getChatCompletions({ line: "!@co", cursor: 4 }, ctx).map(item => item.draft.line)).toEqual(["!@codex "]);
  expect(client.getChatCompletions({ line: "/go b", cursor: 5 }, ctx).map(item => item.draft.line)).toEqual(["/go beta "]);
  expect(client.getChatCompletions({ line: "/resolve b", cursor: 10 }, ctx).map(item => item.draft.line)).toEqual(["/resolve B1 "]);
  expect(client.getChatCompletions({ line: "/keeper set d", cursor: 13 }, ctx).map(item => item.draft.line)).toEqual(["/keeper set desk "]);
});

test("shared chat addressing matches tt chat roster parity and enforces prefix/broadcast keeper rules", () => {
  // 1. Prefix collision and reserved broadcast words (cod vs codex, everyone/all, @desk @everyone).
  const collisionRoom: Room & { keeper: string } = {
    id: "room-c",
    name: "alpha",
    keeper: "desk",
    agents: [
      { id: "codex:2222bbbb", harness: "codex", state: "idle" },
      { id: "claude:1111aaaa", harness: "claude", display_name: "reviewer", state: "working" }
    ]
  };
  const keepers = [
    { alias: "desk", reachable: true },
    { alias: "cod", reachable: true },
    { alias: "everyone", reachable: true },
    { alias: "all", reachable: true }
  ];
  const ctx = { room: collisionRoom, rooms: [collisionRoom], archivedRooms: [], keepers, availableActions: new Set<string>() };

  // @ and /to completions MUST exclude keepers shadowed by member prefix ("cod") or broadcast ("everyone", "all").
  const atLabels = client.getChatCompletions({ line: "@", cursor: 1 }, ctx).map(item => ({ label: item.label, kind: item.kind }));
  expect(atLabels).toEqual([
    { label: "@codex", kind: "member" },
    { label: "@reviewer", kind: "member" },
    { label: "@desk", kind: "keeper" },
    { label: "@everyone", kind: "everyone" }
  ]);
  const toLabels = client.getChatCompletions({ line: "/to ", cursor: 4 }, ctx).map(item => ({ label: item.label, kind: item.kind }));
  expect(toLabels).toEqual([
    { label: "codex", kind: "member" },
    { label: "reviewer", kind: "member" },
    { label: "desk", kind: "keeper" }
  ]);
  // Explicit /keeper message still offers colliding keeper aliases.
  expect(client.getChatCompletions({ line: "/keeper message c", cursor: 17 }, ctx).map(item => item.label)).toEqual(["cod"]);
  expect(client.getChatCompletions({ line: "/keeper message e", cursor: 17 }, ctx).map(item => item.label)).toEqual(["everyone"]);

  // Routing agrees with completion: @cod targets codex, @everyone broadcasts, @desk @everyone is refused as mixed private+room.
  expect(client.resolveChatTargets(["cod"], collisionRoom, keepers)).toEqual({ kind: "members", agent_ids: ["codex:2222bbbb"] });
  expect(client.resolveChatTargets(["everyone"], collisionRoom, keepers)).toEqual({ kind: "room", agent_ids: [] });
  expect(client.resolveChatTargets(["all"], collisionRoom, keepers)).toEqual({ kind: "room", agent_ids: [] });
  expect(client.resolveChatTargets(["desk", "everyone"], collisionRoom, keepers)).toMatchObject({ error: expect.stringContaining("separately") });
  expect(client.resolveChatTargets(["everyone", "desk"], collisionRoom, keepers)).toMatchObject({ error: expect.stringContaining("separately") });
  expect(client.resolveChatTargets(["rev"], collisionRoom, keepers)).toEqual({ kind: "members", agent_ids: ["claude:1111aaaa"] });

  // 2. Live/lost and multi-live prefix parity against src/cli/chat-format.ts resolveChatRecipients.
  const mkConsoleMember = (agent_id: string, display_name: string | null = null) => ({
    agent_id,
    display_name,
    session_kind: "agent",
    status: "active",
    process_liveness: "alive"
  }) as unknown as RoomMember;

  // 1 live claude + 1 lost claude -> @claude routes ONLY to the live one; lost member still reachable by full id.
  const livePlusLost: Room = {
    id: "room-p",
    name: "parity",
    agents: [
      { id: "claude:1111aaaa", harness: "claude", state: "idle" },
      { id: "claude:2222bbbb", harness: "claude", state: "lost" },
      { id: "grok:3333cccc", harness: "grok", state: "lost" }
    ]
  };
  expect(client.resolveChatTargets(["claude"], livePlusLost, [])).toEqual({ kind: "members", agent_ids: ["claude:1111aaaa"] });
  expect(client.resolveChatTargets(["claude:2222bbbb"], livePlusLost, [])).toEqual({ kind: "members", agent_ids: ["claude:2222bbbb"] });
  expect(client.resolveChatTargets(["grok"], livePlusLost, [])).toEqual({ kind: "members", agent_ids: ["grok:3333cccc"] });
  // Completions display short portal labels while inserting exact unambiguous tokens without changing destinations.
  const liveLostComp = client.getChatCompletions({ line: "@", cursor: 1 }, { room: livePlusLost, rooms: [livePlusLost], archivedRooms: [], keepers: [] });
  expect(liveLostComp.filter(item => item.kind === "member").map(item => item.label)).toEqual(["@claude 1111", "@claude 2222", "@grok"]);
  expect(liveLostComp.filter(item => item.kind === "member").map(item => item.draft.line)).toEqual(["@claude ", "@claude:2222bbbb ", "@grok "]);
  expect(liveLostComp.filter(item => item.kind === "member").map(item => item.description)).toEqual(["", "lost · message held", "lost · message held"]);
  for (const item of liveLostComp.filter(i => i.kind === "member")) {
    const parsed = client.parseChatInput(item.draft.line + "hi") as { to: string[] };
    expect(client.resolveChatTargets(parsed.to, livePlusLost, [])).toEqual({ kind: "members", agent_ids: [item.agentId] });
  }

  // 2 live claudes -> @claude fans out to both (identical to resolveChatRecipients), while completions display short labels and insert exact ids.
  const twoLiveRoom: Room = {
    id: "room-two",
    name: "two",
    agents: [
      { id: "claude:1111aaaa", harness: "claude", state: "idle" },
      { id: "claude:2222bbbb", harness: "claude", state: "working" }
    ]
  };
  const consoleMembers = [mkConsoleMember("claude:1111aaaa"), mkConsoleMember("claude:2222bbbb")];
  expect(client.resolveChatTargets(["claude"], twoLiveRoom, [])).toEqual({
    kind: "members",
    agent_ids: (resolveChatRecipients(["claude"], consoleMembers, "human:op") as { agent_ids: string[] }).agent_ids
  });
  const twoLiveComp = client.getChatCompletions({ line: "@", cursor: 1 }, { room: twoLiveRoom, rooms: [twoLiveRoom], archivedRooms: [], keepers: [] });
  expect(twoLiveComp.filter(item => item.kind === "member").map(item => item.label)).toEqual(["@claude 1111", "@claude 2222"]);
  expect(twoLiveComp.filter(item => item.kind === "member").map(item => item.draft.line)).toEqual(["@claude:1111aaaa ", "@claude:2222bbbb "]);
  for (const item of twoLiveComp.filter(i => i.kind === "member")) {
    const parsed = client.parseChatInput(item.draft.line + "hi") as { to: string[] };
    expect(client.resolveChatTargets(parsed.to, twoLiveRoom, [])).toEqual({ kind: "members", agent_ids: [item.agentId] });
  }

  // 2 lost claudes with no live claude -> refused (matches console lost.every(m => m.length === 1)).
  const twoLostRoom: Room = {
    id: "room-lost",
    name: "lost",
    agents: [
      { id: "claude:1111aaaa", harness: "claude", state: "lost" },
      { id: "claude:2222bbbb", harness: "claude", state: "lost" }
    ]
  };
  expect(client.resolveChatTargets(["claude"], twoLostRoom, [])).toMatchObject({ error: expect.stringContaining("More than one lost member") });
});

test("chat completions keep short labels by default and disambiguate colliding human or display_name labels", () => {
  // Single human session stays short ("@alex", "alex").
  const singleHuman: Room = {
    id: "room-h1",
    name: "alpha",
    agents: [{ id: "human:alex:chat:aaaa1111", harness: "human", state: "idle" }]
  };
  const h1Ctx = { room: singleHuman, rooms: [singleHuman], archivedRooms: [], keepers: [] };
  expect(client.getChatCompletions({ line: "@h", cursor: 2 }, h1Ctx).map(i => i.label)).toEqual(["@alex"]);
  expect(client.getChatCompletions({ line: "/to h", cursor: 5 }, h1Ctx).map(i => i.label)).toEqual(["alex"]);
  expect(client.getChatCompletions({ line: "/kick a", cursor: 7 }, h1Ctx).map(i => i.label)).toEqual(["alex"]);

  // Two distinct sessions for the same person append the shortest unique session suffix across @, /to, and /kick.
  const twoHumans: Room = {
    id: "room-h2",
    name: "alpha",
    agents: [
      { id: "human:alex:chat:aaaa1111", harness: "human", state: "idle" },
      { id: "human:alex:chat:bbbb2222", harness: "human", state: "idle" }
    ]
  };
  const h2Ctx = { room: twoHumans, rooms: [twoHumans], archivedRooms: [], keepers: [] };
  const atHumans = client.getChatCompletions({ line: "@human", cursor: 6 }, h2Ctx);
  expect(atHumans.map(i => i.label)).toEqual(["@alex aaaa", "@alex bbbb"]);
  expect(atHumans.map(i => i.draft.line)).toEqual(["@human:alex:chat:aaaa1111 ", "@human:alex:chat:bbbb2222 "]);
  for (const item of atHumans) {
    const parsed = client.parseChatInput(item.draft.line + "hi") as { to: string[] };
    expect(client.resolveChatTargets(parsed.to, twoHumans, [])).toEqual({ kind: "members", agent_ids: [item.agentId] });
  }
  const toHumans = client.getChatCompletions({ line: "/to human", cursor: 9 }, h2Ctx);
  expect(toHumans.map(i => i.label)).toEqual(["alex aaaa", "alex bbbb"]);
  expect(toHumans.map(i => i.draft.line)).toEqual(["/to human:alex:chat:aaaa1111 ", "/to human:alex:chat:bbbb2222 "]);
  const kickHumans = client.getChatCompletions({ line: "/kick alex", cursor: 10 }, h2Ctx);
  expect(kickHumans.map(i => i.label)).toEqual(["alex aaaa", "alex bbbb"]);
  expect(kickHumans.map(i => i.draft.line)).toEqual(["/kick human:alex:chat:aaaa1111 ", "/kick human:alex:chat:bbbb2222 "]);

  // Same trailing hash on different session kinds falls back to the session-kind remainder; base + session stays minimal.
  const mixedHumans: Room = {
    id: "room-h3",
    name: "alpha",
    agents: [
      { id: "human:alex:chat:aaaa1111", harness: "human", state: "idle" },
      { id: "human:alex:portal:aaaa1111", harness: "human", state: "idle" }
    ]
  };
  const mixedAt = client.getChatCompletions({ line: "@human", cursor: 6 }, { room: mixedHumans, rooms: [mixedHumans], archivedRooms: [], keepers: [] });
  expect(mixedAt.map(i => i.label)).toEqual(["@alex chat", "@alex port"]);

  // Colliding display_name vs human username also disambiguates.
  const displayClash: Room = {
    id: "room-h4",
    name: "alpha",
    agents: [
      { id: "claude:1111aaaa", harness: "claude", display_name: "alex", state: "idle" },
      { id: "human:alex:chat:2222bbbb", harness: "human", state: "idle" }
    ]
  };
  const clashAt = client.getChatCompletions({ line: "@", cursor: 1 }, { room: displayClash, rooms: [displayClash], archivedRooms: [], keepers: [] })
    .filter(i => i.kind === "member");
  expect(clashAt.map(i => i.label)).toEqual(["@alex 1111", "@alex 2222"]);

  // Global reservation prevents generated suffixes from colliding with existing multi-agent harness labels across @, /to, and /kick.
  const globalClash: Room = {
    id: "room-h5",
    name: "alpha",
    agents: [
      { id: "human:claude:chat:aaaa1111", harness: "human", state: "idle" },
      { id: "human:claude:chat:bbbb2222", harness: "human", state: "idle" },
      { id: "claude:aaaa3333", harness: "claude", state: "idle" },
      { id: "claude:cccc4444", harness: "claude", state: "idle" }
    ]
  };
  const globalCtx = { room: globalClash, rooms: [globalClash], archivedRooms: [], keepers: [] };
  const globalAt = client.getChatCompletions({ line: "@", cursor: 1 }, globalCtx).filter(i => i.kind === "member");
  expect(globalAt.map(i => i.label)).toEqual(["@claude aaaa1", "@claude bbbb", "@claude aaaa", "@claude cccc"]);
  expect(new Set(globalAt.map(i => i.label.toLowerCase())).size).toBe(4);
  for (const item of globalAt) {
    const parsed = client.parseChatInput(item.draft.line + "hi") as { to: string[] };
    expect(client.resolveChatTargets(parsed.to, globalClash, [])).toEqual({ kind: "members", agent_ids: [item.agentId] });
  }
  const globalTo = client.getChatCompletions({ line: "/to ", cursor: 4 }, globalCtx).filter(i => i.kind === "member");
  expect(globalTo.map(i => i.label)).toEqual(["claude aaaa1", "claude bbbb", "claude aaaa", "claude cccc"]);
  expect(new Set(globalTo.map(i => i.label.toLowerCase())).size).toBe(4);
  const globalKick = client.getChatCompletions({ line: "/kick ", cursor: 6 }, globalCtx).filter(i => i.kind === "member");
  expect(globalKick.map(i => i.label)).toEqual(["claude aaaa1", "claude bbbb", "claude aaaa", "claude cccc"]);
  expect(new Set(globalKick.map(i => i.label.toLowerCase())).size).toBe(4);
});

// ── Message text ──────────────────────────────────────────────────────────

type Inline = { t: string; v?: string; name?: string; href?: string; c?: Inline[] };
type Block = { type: string; level?: number; text?: string; lang?: string; start?: number; inline?: Inline[];
  items?: Array<{ depth: number; inline: Inline[] }> };
const md = client as unknown as {
  markdown(text: unknown): Block[]; safeLinkHref(href: unknown): string; senderTone(member: unknown): string; harnessTone(harness: unknown): string;
  mentionTone(name: string, room: Room | null): string;
};
/** Every node of a parsed message, however deeply nested. */
function inlineParts(blocks: Block[]): Inline[] {
  const out: Inline[] = [];
  const visit = (parts: Inline[] = []) => { for (const part of parts) { out.push(part); visit(part.c); } };
  for (const block of blocks) { visit(block.inline); for (const item of block.items ?? []) visit(item.inline); }
  return out;
}
const plain = (blocks: Block[]) => inlineParts(blocks).filter(part => part.t === "text" || part.t === "code").map(part => part.v).join("");

test("message text is parsed into the few marks chat uses", () => {
  expect(md.markdown("Plain **bold** and *leaning* with `code` here.")).toEqual([{ type: "p", inline: [
    { t: "text", v: "Plain " }, { t: "b", c: [{ t: "text", v: "bold" }] }, { t: "text", v: " and " },
    { t: "i", c: [{ t: "text", v: "leaning" }] }, { t: "text", v: " with " }, { t: "code", v: "code" }, { t: "text", v: " here." }] }]);
  expect(md.markdown("## Plan\n\n- one\n  - nested `x`\n- two\n\n3. third\n4) fourth\n\n> quoted\n\nfirst line\nsecond line")).toEqual([
    { type: "h", level: 2, inline: [{ t: "text", v: "Plan" }] },
    { type: "ul", items: [{ depth: 0, inline: [{ t: "text", v: "one" }] },
      { depth: 1, inline: [{ t: "text", v: "nested " }, { t: "code", v: "x" }] }, { depth: 0, inline: [{ t: "text", v: "two" }] }] },
    { type: "ol", start: 3, items: [{ depth: 0, inline: [{ t: "text", v: "third" }] }, { depth: 0, inline: [{ t: "text", v: "fourth" }] }] },
    { type: "quote", inline: [{ t: "text", v: "quoted" }] },
    // A single line break inside a paragraph is kept, as chat messages are written.
    { type: "p", inline: [{ t: "text", v: "first line" }, { t: "br" }, { t: "text", v: "second line" }] }]);
  // The dot bullets agents often write make a list too.
  expect(md.markdown("• first\n• second").map(block => [block.type, block.items?.length])).toEqual([["ul", 2]]);
  // A fence keeps its lines exactly, and one left open still ends with the message.
  expect(md.markdown("```ts\nconst a = `<b>`;\n  **not bold**\n```\nafter")).toEqual([
    { type: "code", lang: "ts", text: "const a = `<b>`;\n  **not bold**" }, { type: "p", inline: [{ t: "text", v: "after" }] }]);
  expect(md.markdown("```\nleft open")).toEqual([{ type: "code", lang: "", text: "left open" }]);
  // Marks that do not close, and names with underscores, stay as written.
  expect(plain(md.markdown("a ** b * c _ d snake_case_name 2*3*4 `open"))).toBe("a ** b * c _ d snake_case_name 2*3*4 `open");
  expect(md.markdown("\\*not leaning\\*")).toEqual([{ type: "p", inline: [{ t: "text", v: "*not leaning*" }] }]);
  expect(md.markdown("")).toEqual([]);
  expect(md.markdown(null)).toEqual([]);
});

test("message text never becomes markup: tags stay text and only plain web and mail links are kept", () => {
  const hostile = [
    "<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<a href=\"javascript:alert(1)\">x</a>",
    "<iframe src=\"https://evil.example\"></iframe>", "<svg/onload=alert(1)>", "<b>bold</b>", "&lt;script&gt;",
    "<style>body{display:none}</style>", "<!-- comment -->"
  ];
  for (const text of hostile) {
    const blocks = md.markdown(text);
    // The only node kinds a message can ever produce. None of them carries a tag name or an attribute.
    const kinds = new Set(["text", "code", "b", "i", "link", "mention", "br"]);
    expect(blocks.every(block => ["p", "h", "ul", "ol", "quote", "code"].includes(block.type)), text).toBe(true);
    expect(inlineParts(blocks).every(part => kinds.has(part.t)), text).toBe(true);
    for (const block of blocks) expect(Object.keys(block).every(key => ["type", "inline", "items", "level", "text", "lang", "start"].includes(key))).toBe(true);
  }
  expect(plain(md.markdown("<script>alert(1)</script>"))).toBe("<script>alert(1)</script>");
  expect(plain(md.markdown("**<img src=x onerror=alert(1)>**"))).toBe("<img src=x onerror=alert(1)>");

  // A link is kept only for http, https and mailto. Anything else is left as the text that was typed.
  const links = (text: string) => inlineParts(md.markdown(text)).filter(part => part.t === "link").map(part => part.href);
  expect(links("[docs](https://example.test/a?b=1) and [mail](mailto:someone@example.test)"))
    .toEqual(["https://example.test/a?b=1", "mailto:someone@example.test"]);
  for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)",
    "data:text/html,<script>alert(1)</script>", "vbscript:x", "file:///etc/passwd", "//evil.example", "/relative",
    "ftp://example.test"]) {
    expect(links(`[click](${bad})`), bad).toEqual([]);
    expect(md.safeLinkHref(bad), bad).toBe("");
  }
  // An address with a quote or a bracket in it is refused whole. Typed bare, it links only up to that character.
  expect(md.safeLinkHref("https://example.test/a b")).toBe("");
  for (const bad of ["https://example.test/\"onmouseover=\"alert(1)", "https://example.test/<script>"]) {
    expect(md.safeLinkHref(bad), bad).toBe("");
    expect(links(`[click](${bad})`), bad).toEqual(["https://example.test/"]);
  }
  // Another scheme in front of a web address is not followed: only the plain address after it links.
  expect(md.safeLinkHref("blob:https://example.test/1")).toBe("");
  expect(links("[click](blob:https://example.test/1)")).toEqual(["https://example.test/1"]);
  expect(plain(md.markdown("[click](javascript:alert(1))"))).toBe("[click](javascript:alert(1))");
  expect(md.safeLinkHref("https://example.test/path")).toBe("https://example.test/path");
  expect(md.safeLinkHref(undefined)).toBe("");
  // A bare address links itself, without the sentence's closing punctuation.
  expect(md.markdown("see https://example.test/x). Then")).toEqual([{ type: "p", inline: [{ t: "text", v: "see " },
    { t: "link", href: "https://example.test/x", c: [{ t: "text", v: "https://example.test/x" }] }, { t: "text", v: "). Then" }] }]);
  // A link's words are text: marks and addresses inside them are not parsed again.
  expect(md.markdown("[**x** https://evil.example](https://example.test)")[0]!.inline).toEqual([
    { t: "link", href: "https://example.test", c: [{ t: "text", v: "**x** https://evil.example" }] }]);
  // Deep nesting stops rather than recursing without end.
  expect(() => md.markdown("*".repeat(4000) + "x" + "*".repeat(4000))).not.toThrow();
  expect(() => md.markdown("[".repeat(3000) + "](https://example.test)")).not.toThrow();
});

test("an @mention is found on its own, not inside an address or a path", () => {
  const mentions = (text: string) => inlineParts(md.markdown(text)).filter(part => part.t === "mention").map(part => part.name);
  expect(mentions("@codex please, and @claude:1a2b. Also (@grok)")).toEqual(["codex", "claude:1a2b", "grok"]);
  expect(mentions("mail someone@example.test, path a/@b, code `@codex`, twice @@x")).toEqual([]);
});

test("a sender keeps one colour, and a mention takes the colour of the member it names", () => {
  expect(["claude:1", "codex:2", "grok:3", "agy:4", "antigravity:5", "opencode:6", "human:someone"].map(id => md.senderTone(id)))
    .toEqual(["claude", "codex", "grok", "agy", "agy", "opencode", "human"]);
  // Anyone else gets one of the spare colours, the same one each time.
  expect(md.senderTone("zed:9")).toMatch(/^spare-[123]$/);
  expect(md.senderTone("zed:9")).toBe(md.senderTone({ id: "zed:9" }));
  // A harness named on its own, as a keeper's is, has the same tone as its members; an unknown one has none.
  expect(["claude", "Codex", "antigravity", "other", "", null].map(name => md.harnessTone(name))).toEqual(["claude", "codex", "agy", "", "", ""]);
  expect(md.senderTone("")).toBe("");
  const here: Room = { id: "r", name: "r", agents: [{ id: "claude:aaaa1111" }, { id: "claude:bbbb2222" }, { id: "codex:cccc3333" }] };
  expect(md.mentionTone("codex", here)).toBe("codex");
  expect(md.mentionTone("claude", here)).toBe("claude");
  expect(md.mentionTone("claude:aaaa", here)).toBe("claude");
  expect(md.mentionTone("everyone", here)).toBe("all");
  // A prefix that names members of different harnesses names no one colour.
  expect(md.mentionTone("c", here)).toBe("all");
  expect(md.mentionTone("grok", here)).toBe("");
  expect(md.mentionTone("codex", null)).toBe("");
});

test.each(["room.start", "room.invite"])("first full-access %s asks once and confirms with a fresh request ID", async name => {
  for (const accept of [false, true]) {
    const confirm = vi.fn(() => accept);
    const f = connected({
      confirm,
      meta: { ...META, theme: { name: "fixture", uses: { data: [], actions: [name] } },
        catalogue: { data: [], actions: [{ name, confirm: false }] } },
      onPost: (_url, init) => {
        const body = JSON.parse(init.body);
        return body.confirmed
          ? { ok: true, status: 200, json: async () => ({ ok: true }) }
          : { ok: false, status: 409, json: async () => ({ ok: false,
            code: "headless_access_confirmation_required", message: "Full access" }) };
      }
    });
    await f.settle();
    expect(await f.client.act(name, { restricted: false })).toMatchObject(accept ? { ok: true } : { ok: false, code: "cancelled" });
    expect(confirm).toHaveBeenCalledExactlyOnceWith("Full access");
    expect(f.posts).toHaveLength(accept ? 2 : 1);
    if (accept) {
      expect(f.posts[1]!.body).toMatchObject({ confirmed: true, args: f.posts[0]!.body.args });
      expect(f.posts[1]!.body.request_id).not.toBe(f.posts[0]!.body.request_id);
    }
    f.portal.stop();
  }
});

test("G54 Portal.act supports AbortSignal and passes through snapshot/SSE settings_batches", async () => {
  let seenSignal: AbortSignal | undefined;
  let rejectFetch: ((err: Error) => void) | null = null;
  const batch1 = { operation_id: "op-1", status: "queued", items: [] };
  const batch2 = { operation_id: "op-1", status: "completed", items: [] };
  const f = connected({
    snapshot: () => ({ api: 1, launch: "launch-1", rev: 3, rooms: [], keepers: [], needs: [], workers: [], settings_batches: [batch1] }),
    meta: {
      ...META,
      theme: { name: "fixture", uses: { data: ["workers"], actions: ["models.batch_preview"] } },
      catalogue: { data: ["workers"], actions: [{ name: "models.batch_preview", confirm: false }] }
    },
    onPost: (_url, init) => {
      seenSignal = (init as { signal?: AbortSignal }).signal;
      return new Promise((_resolve, reject) => {
        rejectFetch = reject;
        seenSignal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
  });
  await f.settle();

  // Pre-aborted signal returns aborted immediately without posting.
  const preAborted = new AbortController();
  preAborted.abort();
  const resPre = await f.client.act("models.batch_preview", { items: [] }, { signal: preAborted.signal });
  expect(resPre).toMatchObject({ ok: false, code: "aborted" });
  expect(resPre.retry).toBeUndefined();
  expect(f.posts).toHaveLength(0);

  // Mid-flight abort forwards AbortSignal to fetch and returns aborted (retry: false).
  const ctrl = new AbortController();
  const pending = f.client.act("models.batch_preview", { items: [] }, { signal: ctrl.signal });
  await new Promise((resolve) => setImmediate(resolve));
  expect(seenSignal).toBe(ctrl.signal);
  expect(rejectFetch).not.toBeNull();
  ctrl.abort();
  const resMid = await pending;
  expect(resMid).toMatchObject({ ok: false, code: "aborted" });
  expect(resMid.retry).toBeUndefined();

  // Snapshot and incremental SSE "settings_batches" events update state.settings_batches.
  expect((f.changes[f.changes.length - 1] as { settings_batches?: unknown[] }).settings_batches).toEqual([batch1]);
  f.feed({ api: 1, launch: "launch-1", rev: 4, kind: "settings_batches", payload: [batch2] });
  await f.settle();
  expect((f.changes[f.changes.length - 1] as { settings_batches?: unknown[] }).settings_batches).toEqual([batch2]);
  f.portal.stop();
});

test("G54 Portal.reserveAction enables first-send durable batch_apply through lost reply and exact-ID reconcile", async () => {
  let mode: "drop" | "ok" = "drop";
  const f = connected({
    meta: {
      ...META,
      theme: { name: "fixture", uses: { data: ["workers"], actions: ["models.batch_apply", "models.batch_status"] } },
      catalogue: { data: ["workers"], actions: [
        { name: "models.batch_apply", confirm: false },
        { name: "models.batch_status", confirm: false }
      ] }
    },
    onPost: (_url, init) => {
      const body = JSON.parse(init.body);
      if (mode === "drop") throw new Error("network down");
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { operation_id: body.request_id, status: "active", items: [] } }) };
    }
  });
  await f.settle();

  const args = { items: [{ worker_id: "w1", confirmation: "c1", edit: { model: "m2", expected: { worker_id: "w1", fence: "f1" } } }], role_batches: [], confirmed_restart_workers: [] };
  // Unreserved arbitrary ID still fails retry_expired with zero POSTs.
  const unreserved = await f.client.act("models.batch_apply", args, { requestId: "sb-arbitrary" });
  expect(unreserved).toMatchObject({ ok: false, code: "retry_expired" });
  expect(f.posts).toHaveLength(0);

  // Reserved collision-resistant ID posts on first send, survives past RETRY_WINDOW_MS when durable, rejects altered payload/confirmed, and replays exact ID.
  const opId = f.client.reserveAction("models.batch_apply", args, { durable: true });
  expect(opId).toMatch(/^[0-9a-f]{32}$/);
  const first = await f.client.act("models.batch_apply", args, { requestId: opId!, durable: true });
  expect(first).toMatchObject({ ok: false, code: "unreachable", retry: true, request_id: opId });
  expect(f.posts).toHaveLength(1);
  expect(f.posts[0]!.body.request_id).toBe(opId);

  // Advance past normal 45s retry window: durable reservation still allows exact-ID reconcile, while altered args or confirmed bit fail retry_expired.
  f.clock.now += 120_000;
  expect(await f.client.act("models.batch_apply", { ...args, items: [] }, { requestId: opId!, durable: true }))
    .toMatchObject({ ok: false, code: "retry_expired" });
  expect(await f.client.act("models.batch_apply", args, { requestId: opId!, confirmed: true, durable: true }))
    .toMatchObject({ ok: false, code: "retry_expired" });
  expect(f.posts).toHaveLength(1);

  mode = "ok";
  const replay = await f.client.act("models.batch_apply", args, { requestId: opId!, durable: true });
  expect(replay).toMatchObject({ ok: true, request_id: opId, result: { operation_id: opId } });
  expect(f.posts).toHaveLength(2);
  expect(f.posts[1]!.body.request_id).toBe(opId);
  f.portal.stop();
});

test("G65/G66 Portal session state helpers and formatRecoverySummary handle persistence, size caps, quota errors, and recovery phases", async () => {
  const storage = new Map<string, string>();
  const sandbox: Record<string, unknown> = {
    sessionStorage: {
      get length() { return storage.size; },
      key: (i: number) => Array.from(storage.keys())[i] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); }
    },
    Date: { now: () => 1_000_000 }
  };
  vm.runInNewContext(fs.readFileSync(path.resolve("themes/portal.js"), "utf8"), sandbox);
  const client = sandbox.RoomsPortal as {
    saveState: (key: string, value: unknown) => boolean;
    loadState: (key: string) => unknown;
    clearState: (key: string) => void;
    listState: (prefix: string) => Record<string, unknown>;
    formatRecoverySummary: (recovery: Record<string, unknown> | null, daemonRunning?: boolean) => string;
  };

  expect(client.saveState("orrery:draft:r1", "hello draft")).toBe(true);
  expect(client.saveState("orrery:draft:r2", "second draft")).toBe(true);
  expect(client.saveState("other:k", { n: 1 })).toBe(true);
  expect(client.loadState("orrery:draft:r1")).toBe("hello draft");
  expect(client.listState("orrery:draft:")).toEqual({ r1: "hello draft", r2: "second draft" });

  // Oversized payloads (> 128 KiB) are rejected cleanly without throwing.
  expect(client.saveState("orrery:huge", "x".repeat(140_000))).toBe(false);
  expect(client.loadState("orrery:huge")).toBeNull();

  client.clearState("orrery:draft:r1");
  expect(client.loadState("orrery:draft:r1")).toBeNull();
  expect(client.listState("orrery:draft:")).toEqual({ r2: "second draft" });

  // formatRecoverySummary distinguishes queued, starting, retrying, blocked, and stopped server.
  expect(client.formatRecoverySummary(null, true)).toBe("");
  expect(client.formatRecoverySummary({ phase: "queued", ahead: 3, conversation: "same" }, true))
    .toBe("Waiting to start (3 ahead) · same chat");
  expect(client.formatRecoverySummary({ phase: "starting", ahead: 0, conversation: "new" }, true))
    .toBe("Starting (new chat)");
  expect(client.formatRecoverySummary({ phase: "retrying", ahead: 1, cause: "start_timeout", next_at: new Date(1_015_000).toISOString() }, true))
    .toBe("Retrying start (start_timeout) · 1 ahead");
  expect(client.formatRecoverySummary({ phase: "blocked", cause: "resume_failed", action: "Start fresh" }, true))
    .toBe("Blocked: resume_failed — Start fresh");
  expect(client.formatRecoverySummary({ phase: "queued", ahead: 0, conversation: "same" }, false))
    .toBe("Server stopped — waiting to start (same chat)");
  expect(client.formatRecoverySummary({ phase: "starting", ahead: 0, conversation: "same" }, false))
    .toBe("Server stopped — waiting to start (same chat)");
});
