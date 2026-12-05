import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { handleServerCommand } from "../src/cli/server-commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { TalkingStickService } from "../src/service.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { prepareServerRoot, workerStateDirectory } from "../src/server/root.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { TurnLog, workerTurnLogPath } from "../src/server/turn-log.js";
import type { DerivedIdentity } from "../src/identity.js";

const identity = vi.hoisted(() => ({ current: undefined as DerivedIdentity | undefined }));
vi.mock("../src/cli/identity.js", async importOriginal => {
  const original = await importOriginal<typeof import("../src/cli/identity.js")>();
  return { ...original, resolveCliIdentity: () => ({
    identity: identity.current ?? { agent_id: "human:operator", process_metadata: {} },
    source: identity.current ? "harness_cli_env_detection" : "human_cli_default",
    detail: "fixture"
  }) };
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  identity.current = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-turn-cli-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "data");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  vi.stubEnv("TT_SERVER_STATE_DIR", path.join(dir, "server"));
  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  const root = prepareServerRoot(dataDir);
  const service = new TalkingStickService({ dataDir });
  const store = new ServerStore(serverDatabasePath(root.dir));
  cleanup.push(() => service.close(), () => store.close());
  const at = new Date().toISOString();
  store.addWorker({ worker_id: "w1", cwd, harness: "claude", permissions: { harness: "claude", mode: "default" }, env: [] },
    "human:operator", at);
  const file = workerTurnLogPath(workerStateDirectory(root), "w1");
  const { room_id } = service.joinPath({ agent_id: "codex:member", context_path: cwd });
  const log = new TurnLog(file, at, room_id);
  const otherCwd = path.join(dir, "other");
  fs.mkdirSync(otherCwd);
  const other = service.joinPath({ agent_id: "codex:other", context_path: otherCwd }).room_id;
  const keeper: DerivedIdentity = {
    agent_id: "claude:keeper", process_metadata: {
      host_id: os.hostname(), pid: process.pid, process_started_at: getCurrentProcessStartedAt(),
      harness_session_id: "harness:keeper", session_kind: "harness_cli"
    }
  };
  service.registerKeeper({ alias: "keeper", agent_id: keeper.agent_id, endpoint: {
    transport: "claude_inbox", address: path.join(dir, "keeper.sock"), secret: "fixture",
    host_id: os.hostname(), pid: process.pid, process_started_at: keeper.process_metadata.process_started_at!,
    harness_session_id: "harness:keeper"
  } });
  const assign = (id: string, alias: string | null = "keeper") =>
    service.setRoomKeeper({ room_id: id, agent_id: "human:operator", alias });
  const output: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
  const run = (args: string[], signal?: AbortSignal) => handleServerCommand(parseCommand(["server", ...args]), { watchSignal: signal });
  const relocate = () => {
    store.setDesired("w1", "stopped", "human:operator", at);
    const current = store.worker("w1")!;
    expect(store.relocateStoppedWorker({ ...JSON.parse(current.spec_json), cwd: otherCwd }, current, "human:operator", at)).toBe(true);
  };
  return { cwd, file, log, at, room_id, other, keeper, assign, output, run, relocate };
}

test("operator can inspect and watch events in order, resume by cursor, then remove the private file", async () => {
  const f = setup();
  f.log.append("tool_started", f.at, { tool: "shell", text: "sample command" });
  await f.run(["turn", "w1", "--json"]);
  expect(JSON.parse(f.output.join(""))).toMatchObject({ worker_id: "w1", last_tool: "shell", turn: null, queued_inputs: 0 });
  f.output.length = 0;
  const stopper = new AbortController();
  const watch = f.run(["watch", "w1", "--since", "1", "--json"], stopper.signal);
  try {
    await expect.poll(() => f.output).toHaveLength(1);
    f.log.append("tool_output", f.at, { text: "watch fixture line" });
    await expect.poll(() => f.output).toHaveLength(2);
    expect(f.output.map(line => JSON.parse(line))).toMatchObject([
      { seq: 2, text: "sample command" },
      { seq: 3, text: "watch fixture line" }
    ]);
  } finally {
    stopper.abort();
    await watch;
  }
  await f.run(["stop", "w1", "--json"]);
  await f.run(["remove", "w1", "--json"]);
  expect(fs.existsSync(f.file)).toBe(false);
});

test("only the verified keeper of this worker's room can read as a harness", async () => {
  const f = setup();
  f.assign(f.other);
  identity.current = f.keeper;
  await expect(f.run(["turn", "w1"])).rejects.toThrow(/designated keeper/);
  await expect(f.run(["watch", "w1"])).rejects.toThrow(/designated keeper/);
  f.assign(f.room_id);
  identity.current = { ...f.keeper, agent_id: "codex:member" };
  await expect(f.run(["turn", "w1"])).rejects.toThrow(/designated keeper/);
  await expect(f.run(["watch", "w1", "--agent", "human:operator"])).rejects.toThrow(/--agent/);
  identity.current = f.keeper;
  await expect(f.run(["turn", "w1", "--json"])).resolves.toBeUndefined();
  const stopper = new AbortController();
  const watch = f.run(["watch", "w1", "--text"], stopper.signal);
  f.assign(f.room_id, null);
  try {
    await expect(watch).rejects.toThrow(/designated keeper/);
  } finally {
    stopper.abort();
  }
});

test("after a worker moves, the destination keeper only reads destination turn content", async () => {
  const f = setup();
  f.log.append("tool_started", f.at, { tool: "source-tool", text: "source-output" });
  f.relocate();
  f.assign(f.other);
  identity.current = f.keeper;

  await f.run(["turn", "w1", "--json"]);
  expect(JSON.parse(f.output.join(""))).toMatchObject({ last_tool: null });
  f.output.length = 0;
  const stopper = new AbortController();
  const watch = f.run(["watch", "w1", "--json"], stopper.signal);
  try {
    const destination = new TurnLog(f.file, f.at, f.other);
    destination.append("tool_started", f.at, { tool: "destination-tool", text: "destination-output" });
    await expect.poll(() => f.output.join("")).toContain("destination-output");
    expect(f.output.join("")).not.toContain("source-output");
    expect(fs.readFileSync(f.file, "utf8")).not.toContain("source-tool");
  } finally {
    stopper.abort();
    await watch;
  }
});
