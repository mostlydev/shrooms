import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickService } from "../src/service.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { readSeatRoster } from "../src/seat-census.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerSnapshot, readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore } from "../src/server/state.js";

const dirs: string[] = [];
const children: ChildProcess[] = [];
const extraPids: number[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (extraPids.length) {
    const pid = extraPids.pop()!;
    try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
  }
  while (children.length) {
    const child = children.pop()!;
    if (child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }
  }
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function runCliAsync(cliPath: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function cleanCliEnv(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("TT_") ||
      key.startsWith("TALKING_STICK_") ||
      key.startsWith("CLAUDE_CODE_") ||
      key.startsWith("CMUX_") ||
      key.startsWith("HERDR_") ||
      key.startsWith("ANTIGRAVITY_") ||
      key === "TMUX" ||
      key === "TMUX_PANE" ||
      key === "CLAUDECODE" ||
      key === "CLAUDE_SESSION_ID" ||
      key === "CODEX_THREAD_ID" ||
      key === "GROK_AGENT" ||
      key === "GROK_SESSION_ID" ||
      key === "OPENCODE"
    ) {
      delete env[key];
    }
  }
  return {
    ...env,
    TALKING_STICK_DISABLE_SKILL_SYNC: "1",
    TT_NO_AUTO_UPDATE: "1",
    TT_DISABLE_KEEPER_PROMPTS: "1",
    ...overrides
  };
}

function createRaceFixture(withFakeHerdr = false) {
  const root = fs.realpathSync(tempDir("tt-seat-race-"));
  const repo = path.join(root, "shrooms");
  const dataDir = path.join(root, "data");
  const serverStateDir = path.join(root, "server-state");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(serverStateDir, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(home, ".agents", "skills", "rooms"), { recursive: true });
  fs.writeFileSync(path.join(home, ".agents", "skills", "rooms", "SKILL.md"), "# rooms skill\n");
  fs.mkdirSync(path.join(home, ".claude", "skills", "rooms"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "skills", "rooms", "SKILL.md"), "# rooms skill\n");

  const cliPath = path.resolve("dist/cli.js");
  // Wrapper so both tt and harness binaries resolve on PATH.
  fs.writeFileSync(path.join(bin, "tt"), `#!/bin/sh\nexec "${process.execPath}" "${cliPath}" "$@"\n`, { mode: 0o755 });
  for (const name of ["codex", "claude"]) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }

  const herdrSplitsPath = path.join(root, "herdr-splits.log");
  const herdrPidsPath = path.join(root, "herdr-pids.log");
  const herdrStatePath = path.join(root, "herdr-state.json");

  if (withFakeHerdr) {
    const fakeHerdrScript = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const splitsPath = ${JSON.stringify(herdrSplitsPath)};
const pidsPath = ${JSON.stringify(herdrPidsPath)};
const statePath = ${JSON.stringify(herdrStatePath)};
const cliPath = ${JSON.stringify(cliPath)};
const nodeBin = ${JSON.stringify(process.execPath)};

function loadState() {
  try { return JSON.parse(fs.readFileSync(statePath, "utf8")); }
  catch { return { nextPane: 2, panes: {}, agents: [] }; }
}
function saveState(state) { fs.writeFileSync(statePath, JSON.stringify(state)); }

if (args[0] === "pane" && args[1] === "layout") {
  console.log(JSON.stringify({ pane_id: args[2], rect: { x: 0, y: 0, width: 200, height: 60 } }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "list") {
  console.log(JSON.stringify(loadState().agents));
  process.exit(0);
}
if (args[0] === "integration" && args[1] === "status") {
  console.log("codex: current\\nclaude: current");
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "split") {
  const state = loadState();
  const paneId = "w1:p" + state.nextPane++;
  const cwd = args[args.indexOf("--cwd") + 1];
  const env = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--env" && args[i + 1]) {
      const eq = args[i + 1].indexOf("=");
      if (eq > 0) env[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
    }
  }
  state.panes[paneId] = { cwd, env };
  saveState(state);
  fs.appendFileSync(splitsPath, paneId + "\\n");
  console.log(JSON.stringify({ pane_id: paneId }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "start") {
  const state = loadState();
  const paneId = args[2];
  const name = args[args.indexOf("--name") + 1];
  const kind = args[args.indexOf("--kind") + 1];
  const pane = state.panes[paneId] || { cwd: process.cwd(), env: {} };
  const threadId = "pane-race-" + paneId.replace(/[^a-z0-9]/gi, "-");
  // Keep a real live process alive so process_liveness stays alive while the test checks.
  const holder = spawn(nodeBin, ["-e", \`
    const { execFileSync } = require("node:child_process");
    execFileSync(process.execPath, [\${JSON.stringify(cliPath)}, "join", \${JSON.stringify(pane.cwd)}, "--json"], {
      env: { ...process.env, CODEX_THREAD_ID: \${JSON.stringify(threadId)}, HERDR_ENV: "1", HERDR_PANE_ID: \${JSON.stringify(paneId)}, ...(\${JSON.stringify(pane.env)}) },
      stdio: "ignore"
    });
    setTimeout(() => {}, 30000);
  \`], { detached: true, stdio: "ignore", env: process.env });
  holder.unref();
  fs.appendFileSync(pidsPath, holder.pid + "\\n");
  state.agents.push({ name, kind, pane_id: paneId, status: "running", pid: holder.pid, session_id: threadId });
  saveState(state);
  console.log(JSON.stringify({ pane_id: paneId, name, kind, status: "running", pid: holder.pid, session_id: threadId }));
  process.exit(0);
}
if (args[0] === "pane" && args[1] === "focus") {
  console.log("{}");
  process.exit(0);
}
console.error("Unexpected fake herdr args:", args.join(" "));
process.exit(1);
`;
    fs.writeFileSync(path.join(bin, "herdr"), fakeHerdrScript, { mode: 0o755 });
  }

  return { root, repo, dataDir, serverStateDir, home, bin, cliPath, herdrSplitsPath, herdrPidsPath };
}

describe("busy-roster short retry", () => {
  function spawnExclusiveLocker(dbPath: string): Promise<{ child: ChildProcess; locked: Promise<void>; releaseIn: (ms: number) => void }> {
    const script = `
      const Database = require("better-sqlite3");
      const db = new Database(${JSON.stringify(dbPath)});
      db.pragma("locking_mode = EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE");
      db.prepare("UPDATE workers SET desired_version = desired_version WHERE 1 = 0").run();
      process.stdout.write("LOCKED\\n");
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        const ms = Number(String(chunk).trim());
        if (!Number.isFinite(ms)) return;
        setTimeout(() => {
          db.exec("COMMIT");
          db.close();
          process.exit(0);
        }, ms);
      });
    `;
    const child = spawn(process.execPath, ["-e", script], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    const locked = new Promise<void>((resolve, reject) => {
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
        if (out.includes("LOCKED")) resolve();
      });
      child.stderr.on("data", (chunk) => { err += String(chunk); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (!out.includes("LOCKED")) reject(new Error(`Locker exited early (${code}): ${err}`));
      });
    });
    return Promise.resolve({
      child,
      locked,
      releaseIn: (ms: number) => { child.stdin.write(`${ms}\n`); }
    });
  }

  test("retries past a brief exclusive lock on server.sqlite and returns the roster", async () => {
    const root = tempDir("tt-busy-retry-");
    const dataDir = path.join(root, "data");
    const stateDir = path.join(root, "state");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const env = { TALKING_STICK_DATA_DIR: dataDir, TT_SERVER_STATE_DIR: stateDir };
    const serverRoot = prepareServerRoot(dataDir, env);
    const dbPath = serverPaths(serverRoot.dir).database;
    const store = new ServerStore(dbPath);
    try {
      store.addWorker({
        worker_id: "repo-codex",
        harness: "codex",
        cwd: repo,
        permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
        env: []
      }, "human:test", new Date().toISOString());
    } finally {
      store.close();
    }

    const { child, locked, releaseIn } = await spawnExclusiveLocker(dbPath);
    await locked;

    // Prove the exclusive lock actually triggers SQLITE_BUSY on a single unretried read.
    const unretried = readServerSnapshot(dataDir, { env });
    expect(unretried).toEqual({ kind: "unavailable", reason: "database" });

    // Release the lock after 90 ms (longer than one 25 ms snapshot attempt, well within the 4-attempt retry window).
    releaseIn(90);

    const roster = readSeatRoster(dataDir, env);
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("close", () => resolve());
    });
    expect(roster.kind).toBe("known");
    if (roster.kind === "known") {
      expect(roster.workers.map((worker) => worker.worker_id)).toEqual(["repo-codex"]);
    }
  });

  test("returns unknown when server.sqlite stays exclusively locked past the retry budget", async () => {
    const root = tempDir("tt-busy-exhaust-");
    const dataDir = path.join(root, "data");
    const stateDir = path.join(root, "state");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const env = { TALKING_STICK_DATA_DIR: dataDir, TT_SERVER_STATE_DIR: stateDir };
    const serverRoot = prepareServerRoot(dataDir, env);
    const dbPath = serverPaths(serverRoot.dir).database;
    const store = new ServerStore(dbPath);
    store.close();

    const { child, locked } = await spawnExclusiveLocker(dbPath);
    await locked;
    try {
      const roster = readSeatRoster(dataDir, env);
      expect(roster).toEqual({
        kind: "unknown",
        detail: "Cannot tell which headless workers hold seats here. Server database is unreadable; see tt server status.",
        remedy: "tt server status"
      });
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe.skipIf(process.platform === "win32")("parallel launches across separate processes", () => {
  function seedRunningServer(dataDir: string, env: NodeJS.ProcessEnv): void {
    const serverRoot = prepareServerRoot(dataDir, env);
    const paths = serverPaths(serverRoot.dir);
    new ServerStore(paths.database).close();
    fs.writeFileSync(paths.lock, JSON.stringify({
      pid: process.pid,
      process_started_at: getCurrentProcessStartedAt()
    }));
  }

  test("two simultaneous headless invites produce exactly one worker and one invite", async () => {
    const f = createRaceFixture(false);
    const service = new TalkingStickService({ dataDir: f.dataDir });
    const room = service.openRoom({ context_path: f.repo });
    service.close();

    const env = cleanCliEnv({
      HOME: f.home,
      PATH: `${f.bin}:${process.env.PATH ?? ""}`,
      TALKING_STICK_DATA_DIR: f.dataDir,
      TT_SERVER_STATE_DIR: f.serverStateDir
    });
    seedRunningServer(f.dataDir, env);
    const args = ["invite", "codex", "--in", room.room_id, "--headless", "--json"];

    const [a, b] = await Promise.all([
      runCliAsync(f.cliPath, args, env),
      runCliAsync(f.cliPath, args, env)
    ]);

    const succeeded = [a, b].filter((run) => run.code === 0);
    const failed = [a, b].filter((run) => run.code !== 0);
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(JSON.parse(succeeded[0].stdout)).toMatchObject({ status: "invited", harness: "codex" });
    expect(failed[0].stderr).toMatch(/already has a headless worker/);

    const serverRoot = prepareServerRoot(f.dataDir, env);
    const store = new ServerStore(serverPaths(serverRoot.dir).database);
    try {
      expect(readServerWorkers(store.db).filter((worker) => worker.harness === "codex")).toHaveLength(1);
    } finally {
      store.close();
    }
    const verify = new TalkingStickService({ dataDir: f.dataDir });
    try {
      expect(verify.listRoomInvites({ room_id: room.room_id })).toHaveLength(1);
    } finally {
      verify.close();
    }
  });

  test("simultaneous pane up and headless up produce at most one codex agent for the room", async () => {
    const f = createRaceFixture(true);
    const service = new TalkingStickService({ dataDir: f.dataDir });
    const room = service.openRoom({ context_path: f.repo });
    service.close();

    const baseEnv = cleanCliEnv({
      HOME: f.home,
      PATH: `${f.bin}:${process.env.PATH ?? ""}`,
      TALKING_STICK_DATA_DIR: f.dataDir,
      TT_SERVER_STATE_DIR: f.serverStateDir
    });
    seedRunningServer(f.dataDir, baseEnv);
    const paneEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      HERDR_WORKSPACE_ID: "w1"
    };

    try {
      const [paneRun, headlessRun] = await Promise.all([
        runCliAsync(f.cliPath, ["up", "--path", f.repo, "--agents", "codex", "--json"], paneEnv),
        runCliAsync(f.cliPath, ["up", "--headless", "--path", f.repo, "--agents", "codex", "--json"], baseEnv)
      ]);

      // Record any spawned fake-codex holder PIDs for afterEach cleanup.
      if (fs.existsSync(f.herdrPidsPath)) {
        for (const line of fs.readFileSync(f.herdrPidsPath, "utf8").split(/\r?\n/).filter(Boolean)) {
          const pid = Number(line);
          if (Number.isInteger(pid) && pid > 0) extraPids.push(pid);
        }
      }

      // Neither process should crash; headless may exit 1 on Linux when no daemon is running,
      // or exit 0 on macOS/when nothing was added.
      const paneResult = JSON.parse(paneRun.stdout);
      const headlessResult = JSON.parse(headlessRun.stdout);

      const splitCount = fs.existsSync(f.herdrSplitsPath)
        ? fs.readFileSync(f.herdrSplitsPath, "utf8").split(/\r?\n/).filter(Boolean).length
        : 0;
      const serverRoot = prepareServerRoot(f.dataDir, baseEnv);
      const dbPath = serverPaths(serverRoot.dir).database;
      let headlessWorkers = 0;
      if (fs.existsSync(dbPath)) {
        const store = new ServerStore(dbPath);
        try {
          headlessWorkers = readServerWorkers(store.db).filter((worker) => worker.harness === "codex").length;
        } finally {
          store.close();
        }
      }
      const verify = new TalkingStickService({ dataDir: f.dataDir });
      let liveCodexMembers = 0;
      try {
        liveCodexMembers = verify.getRoomState({ room_id: room.room_id, read_only: true }).members
          .filter((member) => member.harness_name === "codex" && member.process_liveness !== "gone").length;
      } finally {
        verify.close();
      }

      expect(splitCount + headlessWorkers).toBe(1);
      if (splitCount === 1) {
        expect(liveCodexMembers).toBe(1);
        expect(headlessWorkers).toBe(0);
        expect(headlessResult.workers).toEqual([]);
        expect(headlessResult.skipped).toEqual([expect.stringMatching(/already live in this room/)]);
      } else {
        expect(headlessWorkers).toBe(1);
        expect(splitCount).toBe(0);
        expect(liveCodexMembers).toBe(0);
        expect(paneResult.agents).toEqual([
          expect.objectContaining({ agent: "codex", state: "skipped", detail: expect.stringMatching(/already has a headless worker/) })
        ]);
      }
    } finally {
      if (fs.existsSync(f.herdrPidsPath)) {
        for (const line of fs.readFileSync(f.herdrPidsPath, "utf8").split(/\r?\n/).filter(Boolean)) {
          const pid = Number(line);
          if (Number.isInteger(pid) && pid > 0) extraPids.push(pid);
        }
      }
    }
  });
});
