import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { MESSAGE_PREVIEW_BYTES } from "../src/message-limits.js";
import { createPortalServer } from "../src/portal/server.js";
import { resolveBuiltinThemeByName } from "../src/portal/theme.js";
import { TalkingStickService } from "../src/service.js";

const HOST = "fixture-host";
const AT = new Date().toISOString();
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

// A NUL, a character split by the preview cut, and trailing newlines.
const awkward = (bytes: number): string => {
  const head = "a\0b" + "x".repeat(MESSAGE_PREVIEW_BYTES - 5) + "🍄";
  return head + "line\n".repeat(Math.ceil((bytes - head.length) / 5)) + "\n\n";
};

async function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g73-portal-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const folder = path.join(root, "alpha");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "package.json"), "{}");
  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", path.join(root, "server"));
  vi.stubEnv("HOME", path.join(root, "home"));
  const service = new TalkingStickService({
    dataDir, hostId: HOST, keeperSessionProof: () => true, processLivenessChecker: () => "alive",
    nativeWakeTransport: { deliver: () => ({ outcome: "queued" }) }
  });
  cleanups.push(() => service.close());
  const room = service.joinPath({ context_path: folder, agent_id: "codex:fixture" });
  const portal = await createPortalServer({ dataDir, theme: resolveBuiltinThemeByName("orrery"), streamOptions: { eventPollMs: 15 } });
  cleanups.push(() => portal.close());

  const call = (method: string, url: string, body?: string, chunked = false) =>
    new Promise<{ status: number; body: any; bytes: number }>((resolve, reject) => {
      const request = http.request({ hostname: "127.0.0.1", port: portal.port, method, path: url, headers: {
        Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token,
        ...(body === undefined ? {} : { "Content-Type": "application/json",
          ...(chunked ? { "Transfer-Encoding": "chunked" } : { "Content-Length": String(Buffer.byteLength(body)) }) })
      } }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks);
          resolve({ status: response.statusCode ?? 0, body: JSON.parse(text.toString("utf8")), bytes: text.length });
        });
      });
      request.on("error", reject);
      request.end(body);
    });
  const act = (name: string, requestId: string, args: unknown, chunked = false) =>
    call("POST", `/api/v1/actions/${name}`, JSON.stringify({ request_id: requestId, args }), chunked);
  const history = `/api/v1/rooms/${room.room_id}/messages`;
  return { root, service, room, portal, call, act, history };
}

test("a long room message is stored once, exactly, and listed as a bounded preview", async () => {
  const { service, room, call, act, history } = await fixture();
  const body = awkward(1_200_000);
  const args = { room_id: room.room_id, body };
  const sent = await act("room.message", "long-1", args);
  expect(sent).toMatchObject({ status: 200, body: { ok: true } });
  const seq = sent.body.result.event_seq;

  const listed = await call("GET", history);
  const [message] = listed.body.messages;
  expect(message).toMatchObject({ seq, body_bytes: Buffer.byteLength(body), body_truncated: true });
  expect(body.startsWith(message.body)).toBe(true);
  // The cut fell inside the mushroom, which is left out rather than broken.
  expect(Buffer.byteLength(message.body)).toBe(MESSAGE_PREVIEW_BYTES - 2);
  expect(listed.bytes).toBeLessThan(2 * MESSAGE_PREVIEW_BYTES);

  const full = await call("GET", `${history}/${seq}`);
  expect(full.body.message.body === body).toBe(true);
  expect(full.body.message).not.toHaveProperty("body_truncated");

  // A retry, chunked this time, is the same message; words that differ past the preview are not.
  expect((await act("room.message", "long-1", args, true)).body).toEqual(sent.body);
  expect(await act("room.message", "long-1", { ...args, body: body + "!" })).toMatchObject({ status: 409, body: { code: "request_id_conflict" } });
  expect(service.getRecentRoomEvents({ room_id: room.room_id, limit: 10, event_types: ["message_sent"] })).toHaveLength(1);
});

test("short messages keep their shape, and only messages may be long", async () => {
  const { room, call, act, history } = await fixture();
  const exact = "é".repeat(MESSAGE_PREVIEW_BYTES / 2);
  for (const [id, body] of [["nul", "a\0b\n\n"], ["edge", exact], ["over", exact + "!"]]) {
    expect((await act("room.message", id, { room_id: room.room_id, body })).status).toBe(200);
  }
  const { messages } = (await call("GET", history)).body;
  expect(messages.map((message: any) => message.body_truncated)).toEqual([undefined, undefined, true]);
  expect(messages[0].body).toBe("a\0b\n\n");
  expect(messages[1].body).toBe(exact);
  expect((await act("goal.close", "goal", { room_id: room.room_id, goal_id: "G1", status: "done", evidence: "x".repeat(40_000) })).status).toBe(413);
  expect((await act("room.message", "room-name", { room_id: "r".repeat(40_000), body: "hi" })).status).toBe(400);
  expect((await act("room.message", "empty", { room_id: room.room_id, body: "" })).status).toBe(400);
});

test("a blocker can be answered at length", async () => {
  const { service, room, act } = await fixture();
  const blocker = service.addBlocker({ room_id: room.room_id, agent_id: "codex:fixture", body: "Which one?" });
  const body = awkward(50_000);
  const answer = await act("blocker.answer", "answer", { room_id: room.room_id, blocker_id: blocker.blocker_id, body });
  expect(answer.status).toBe(200);
  const [event] = service.getRecentRoomEvents({ room_id: room.room_id, limit: 1, event_types: ["message_sent"] });
  expect(event.payload).toMatchObject({ body, resolves: blocker.blocker_id });
});

test("an upload that breaks off sends nothing and does not hold up the next one", async () => {
  const { service, room, portal, act } = await fixture();
  const start = () => {
    const request = http.request({ hostname: "127.0.0.1", port: portal.port, method: "POST", path: "/api/v1/actions/room.message", headers: {
      Host: portal.host, Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json"
    } });
    request.on("error", () => {});
    request.write(`{"request_id":"broken","args":{"room_id":"${room.room_id}","body":"`);
    return request;
  };
  // The first holds the turn, the second leaves while it waits for it.
  const held = start();
  const waiting = start();
  await new Promise(resolve => setTimeout(resolve, 50));
  const next = act("room.message", "after", { room_id: room.room_id, body: awkward(1_100_000) });
  const small = await act("room.message", "small", { room_id: room.room_id, body: "not held up" });
  expect(small.status).toBe(200);
  waiting.destroy();
  held.destroy();
  expect((await next).status).toBe(200);
  const sent = service.getRecentRoomEvents({ room_id: room.room_id, limit: 10, event_types: ["message_sent"] });
  expect(sent.map(event => event.payload?.client_request_id)).toEqual(["small", "after"]);
});

test("the stream carries the preview of a long message", async () => {
  const { service, room, portal } = await fixture();
  const seen: any[] = [];
  const stop = portal.stream.subscribe({ allowedData: resolveBuiltinThemeByName("orrery").allowedData, onEvent: event => seen.push(event) });
  cleanups.push(stop);
  const body = awkward(300_000);
  service.sendMessage({ room_id: room.room_id, agent_id: "codex:fixture", body });
  await vi.waitFor(() => expect(seen.some(event => event.kind === "message")).toBe(true));
  const { message } = seen.find(event => event.kind === "message").payload;
  expect(message).toMatchObject({ body_bytes: Buffer.byteLength(body), body_truncated: true });
  for (const event of seen) expect(JSON.stringify(event).length).toBeLessThan(64 * 1024);
});

test("a private keeper message is read in full only from the keeper's present inbox", async () => {
  const { root, service, call, act } = await fixture();
  const register = (session: string) => service.registerKeeper({ alias: "desk", agent_id: `claude:${session}`, endpoint: {
    harness_session_id: `harness:${session}`, host_id: HOST, pid: 5001, process_started_at: AT,
    transport: "claude_inbox", address: path.join(root, "fixture.sock"), secret: "fixture-only"
  } });
  register("first");
  const body = awkward(200_000);
  expect((await act("keeper.message", "private", { alias: "desk", body })).status).toBe(200);
  const [message] = (await call("GET", "/api/v1/keepers/desk/messages")).body.messages;
  expect(message).toMatchObject({ body_bytes: Buffer.byteLength(body), body_truncated: true, direction: "question" });
  const fullPath = `/api/v1/keepers/desk/messages/${message.seq}`;
  expect((await call("GET", fullPath)).body.message.body === body).toBe(true);
  expect((await call("GET", "/api/v1/keepers/other/messages/" + message.seq)).status).toBe(404);
  service.unregisterKeeper({ alias: "desk", agent_id: "human:tester" });
  register("second");
  expect((await call("GET", fullPath)).status).toBe(404);
});
