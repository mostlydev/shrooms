import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { AntigravityAdapter } from "../src/server/adapters/antigravity.js";
import { ClaudeAdapter } from "../src/server/adapters/claude.js";
import { CodexAdapter } from "../src/server/adapters/codex.js";
import type { Harness, HarnessAdapter, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { Server } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { ServerStore } from "../src/server/state.js";
import { TalkingStickService } from "../src/service.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const posix = test.skipIf(process.platform === "win32");
const ticklessWait = async (check: () => boolean) => {
  const end = Date.now() + 3500;
  while (!check()) {
    if (Date.now() >= end) throw new Error("The protocol did not settle without a daemon tick.");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

async function fixture(harness: Extract<Harness, "codex" | "claude" | "antigravity">, mode = "", tokenless = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-steer-proto-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const trace = path.join(root, "frames.jsonl");
  const gate = path.join(root, "release");
  fs.mkdirSync(cwd);
  fs.mkdirSync(home);
  const client = (name: string) => ({
    command: process.execPath,
    argsPrefix: [fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))],
    startTimeoutMs: 4000,
    requestTimeoutMs: 1000
  });
  let base: HarnessAdapter;
  if (harness === "codex") base = new CodexAdapter({ ...client("codex-app-server.cjs"), home });
  else if (harness === "claude") base = new ClaudeAdapter(client("claude-stream.cjs"));
  else {
    const settings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{ auth: { type: "oauth-personal" } }\n');
    base = new AntigravityAdapter(client("antigravity-acp.cjs"));
  }

  const service = new TalkingStickService({ dataDir });
  cleanup.push(() => service.close());
  const { room_id } = service.openRoom({ context_path: cwd });
  const store = new ServerStore(path.join(root, "server.sqlite"));
  cleanup.push(() => store.close());
  const worker = "fixture-worker";
  const permissions: WorkerSpec["permissions"] = harness === "codex"
    ? { harness, sandbox: "workspace-write", approval: "on-request" } : { harness, mode: "default" };
  store.addWorker({ worker_id: worker, cwd, harness, permissions, env: [
    { name: "HOME", from: "literal", value: home },
    { name: "FIXTURE_MODE", from: "literal", value: mode },
    { name: "FIXTURE_TRACE", from: "literal", value: trace },
    { name: "FIXTURE_STEER_GATE", from: "literal", value: gate }
  ] }, "human:operator", new Date().toISOString());

  let handle: WorkerHandle | undefined;
  let token: string | undefined;
  const adapter: HarnessAdapter = {
    harness,
    capabilities: () => base.capabilities(),
    async start(spec, generation, onSpawn, signal) {
      token = spec.server_env?.TT_SERVER_TOKEN;
      handle = await base.start(spec, generation, onSpawn, signal);
      return handle;
    }
  };
  const server = new Server({ store, adapters: { [harness]: adapter }, processLiveness: () => "alive",
    // The room suite already tests receipt fencing over real sockets. Here the
    // direct intake still uses the real supervisor journal and drain.
    bridge: { ...createRoomBridge(service, { dataDir, hostId: os.hostname() }), fence: () => {} },
    ...(tokenless ? {} : { socketPath: path.join(root, "sock") }) });
  cleanup.push(() => server.shutdown());
  server.reconcileStartup();
  await server.tick();
  await ticklessWait(() => Boolean(handle && store.latestGeneration(worker)?.state === "idle"));
  const live = handle!;
  const steer = (text: string, interrupt = false) => {
    const row = store.createControlRequest({ request_id: "fixture-request", worker_id: worker, kind: "steer",
      actor: "human:operator", steer_text: text, interrupt_first: interrupt, authorized_generation: 1,
      authorized_desired_version: 1, authorized_room_id: room_id, authorized_is_operator: true,
      created_at: new Date().toISOString() });
    server.startControlRequests(worker);
    return row.request_id;
  };
  const olderInput = () => {
    expect(server.acceptIntake({ type: "deliver", worker_id: worker, generation: 1,
      token: token!, batch_token: "fixture-batch", text: "older room input" })).toEqual({ outcome: "queued" });
  };
  const frames = () => fs.existsSync(trace)
    ? fs.readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    : [];
  return { server, gate, store, worker, live, steer, olderInput, frames };
}

posix("real Codex app-server writes a steer with the exact active turn id even without a room endpoint", async () => {
  const f = await fixture("codex", "", true);
  await f.live.submit({ input_id: "busy", text: "busy", mode: "start_turn" });
  const rid = f.steer("fixture direction change");
  await ticklessWait(() => f.store.controlRequest(rid)?.state === "completed");
  const frames = f.frames();
  expect(frames.filter(frame => frame.method === "turn/start")).toHaveLength(1);
  expect(frames.filter(frame => frame.method === "turn/steer")).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ expectedTurnId: "turn-1",
      input: [expect.objectContaining({ text: expect.stringContaining("fixture direction change") })] }) })
  ]);
  expect(f.store.controlRequest(rid)).toMatchObject({ outcome: "accepted", delivery_mode: "steered", native_turn_id: "turn-1" });
});

posix("real Claude stream-json takes the steer before an older room envelope", async () => {
  const f = await fixture("claude", "steer-gated");
  await f.live.submit({ input_id: "claude-first", text: "fixture hold turn", mode: "start_turn" });
  await ticklessWait(() => f.store.latestGeneration(f.worker)?.state === "busy");
  f.olderInput();
  const rid = f.steer("fixture next direction");
  expect(f.store.controlRequest(rid)?.state).toBe("pending");
  fs.writeFileSync(f.gate, "continue");
  await ticklessWait(() => f.frames().filter(frame => frame.type === "user").length === 3);
  const users = f.frames().filter(frame => frame.type === "user").map(frame => frame.message.content);
  expect(users).toEqual(["fixture hold turn", expect.stringContaining("fixture next direction"), "older room input"]);
  expect(f.store.controlRequest(rid)).toMatchObject({ outcome: "accepted", delivery_mode: "next_turn" });
});

posix("real ACP interrupts, writes the steer first and accepts it only on a linked turn_started", async () => {
  const f = await fixture("antigravity");
  await f.live.submit({ input_id: "agy-first", text: "wait", mode: "start_turn" });
  await ticklessWait(() => f.store.latestGeneration(f.worker)?.state === "busy");
  f.olderInput();
  const prompts = () => f.frames().filter(frame => frame.method === "session/prompt").map(frame => frame.params.prompt[0].text);
  const rid = f.steer("fixture delay acceptance", true);
  await ticklessWait(() => {
    const row = f.store.controlRequest(rid);
    return prompts().length === 2 && Boolean(row?.input_id && f.store.inputRow(row.input_id, f.worker, 1)?.state === "written");
  });
  expect(prompts()).toEqual(["wait", expect.stringContaining("fixture delay acceptance")]);
  expect(f.frames().filter(frame => frame.method === "session/cancel")).toHaveLength(1);
  expect(f.store.controlRequest(rid)).toMatchObject({ state: "running", outcome: null, delivery_mode: "after_interrupt" });
  fs.writeFileSync(f.gate, "continue");
  await ticklessWait(() => f.store.controlRequest(rid)?.state === "completed" && prompts().length === 3);
  expect(f.store.controlRequest(rid)).toMatchObject({ outcome: "accepted", native_turn_id: expect.any(String), generation: 1 });
  expect(prompts()[2]).toBe("older room input");
});

posix("a steer blocked by an in-flight prompt wakes as soon as the prompt fence is released", async () => {
  const f = await fixture("claude", "", true);
  const submit = f.live.submit.bind(f.live);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.live.submit = async input => {
    if (input.text !== "fixture unwritten prompt") return submit(input);
    await gate;
    return "rejected";
  };
  const first = f.server.submit(f.worker, "fixture unwritten prompt", "start_turn", "fixture");
  const rid = f.steer("wake after the prompt");
  expect(f.store.controlRequest(rid)?.state).toBe("pending");
  release();
  expect((await first).outcome).toBe("rejected");
  await ticklessWait(() => f.store.controlRequest(rid)?.state === "completed");
  expect(f.store.controlRequest(rid)).toMatchObject({ outcome: "accepted", delivery_mode: "next_turn" });
});

posix("a Codex steer queued before the native turn id is known wakes on turn_started, not the next tick", async () => {
  const f = await fixture("codex", "steer-turn-event", true);
  const submit = f.live.submit.bind(f.live);
  f.live.submit = input => input.text === "fixture before native id" ? Promise.resolve("written") : submit(input);
  await f.server.submit(f.worker, "fixture before native id", "start_turn", "fixture");
  const rid = f.steer("wait for the native turn id");
  expect(f.store.controlRequest(rid)?.state).toBe("pending");
  fs.writeFileSync(f.gate, "continue");
  await ticklessWait(() => f.store.controlRequest(rid)?.state === "completed");
  expect(f.store.controlRequest(rid)).toMatchObject({ outcome: "accepted", native_turn_id: "turn-1" });
});
