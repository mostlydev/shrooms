#!/usr/bin/env node
// Opt-in macOS rehearsal. Launchctl is real. Labels and files are disposable.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleServerCommand } from "../dist/cli/server-commands.js";
import { parseCommand } from "../dist/cli/parser.js";
import { acquireOwnerLock, readServerOwnerLock } from "../dist/server/daemon.js";
import { installRenamedServer } from "../dist/server/install-cutover.js";
import { LAUNCHD_LABEL, PREVIOUS_LAUNCHD_LABEL, launchAgentPath, launchAgentPlist } from "../dist/server/launchd.js";
import { serverRootFor } from "../dist/server/root.js";
import { systemProcessLiveness } from "../dist/server/run.js";
import { ServerStore } from "../dist/server/state.js";
import { getCurrentProcessStartedAt } from "../dist/process-utils.js";

const self = fileURLToPath(import.meta.url);
const domain = `gui/${process.getuid?.()}`;
const launch = args => execFileSync("/bin/launchctl", args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const labelFor = (base, name) => `com.talking-stick.rehearsal.${path.basename(base)}.${name}`;
const running = label => {
  try { return /\bpid\s*=\s*(\d+)/.exec(launch(["print", `${domain}/${label}`]))?.[1]; }
  catch { return undefined; }
};
const loaded = label => {
  try { launch(["print", `${domain}/${label}`]); return true; }
  catch { return false; }
};
const wait = (predicate, message) => {
  for (let i = 0; i < 150; i++) {
    const result = predicate();
    if (result) return result;
    sleep(100);
  }
  throw new Error(message);
};

function fixture(base, mode) {
  const home = path.join(base, "home");
  const data = path.join(base, "data");
  const env = { HOME: home, TT_SERVER_STATE_DIR: path.join(base, "next") };
  const root = serverRootFor(data, env);
  const old = path.join(base, "prior", root.id);
  const oldLabel = labelFor(base, "old");
  const nextLabel = labelFor(base, "next");
  const previousPlist = launchAgentPath(home, PREVIOUS_LAUNCHD_LABEL);
  const nextPlist = launchAgentPath(home);
  const standIn = path.join(base, "stand-in.mjs");
  const executable = process.execPath;
  const oldProgram = [executable, standIn, "supervisor", "run", old];
  const program = [executable, standIn, "server", "run", root.dir];
  const logPath = path.join(base, "logs", "stand-in.log");
  const options = { program, dataDir: data, homeDir: home, stateBase: path.dirname(root.dir), logPath };
  const realPlist = name => path.join(base, `${name}.plist`);

  function launchctl([action, target, plist]) {
    if (action === "print" || action === "bootout") {
      const label = target === `${domain}/${PREVIOUS_LAUNCHD_LABEL}` ? oldLabel
        : target === `${domain}/${LAUNCHD_LABEL}` ? nextLabel : null;
      assert.ok(label, "refusing a target outside the scratch labels");
      const output = launch([action, `${domain}/${label}`]);
      if (mode === "interrupt" && action === "bootout" && label === oldLabel) process.kill(process.pid, "SIGKILL");
      return output;
    }
    assert.equal(action, "bootstrap");
    assert.equal(target, domain);
    assert.ok(plist === previousPlist || plist === nextPlist, "refusing a non-fixture plist");
    const oldJob = plist === previousPlist;
    const label = oldJob ? oldLabel : nextLabel;
    const translated = realPlist(oldJob ? "old" : "new");
    const raw = fs.readFileSync(plist, "utf8");
    fs.writeFileSync(translated, !oldJob && mode === "rollback" ? "invalid plist"
      : raw.replace(oldJob ? PREVIOUS_LAUNCHD_LABEL : LAUNCHD_LABEL, label));
    return launch(["bootstrap", domain, translated]);
  }

  return { home, data, env, root, old, oldLabel, nextLabel, previousPlist, nextPlist, standIn, oldProgram, program,
    logPath, launchctl, options: { ...options, launchctl } };
}

async function runStep(base, mode) {
  const f = fixture(base, mode);
  Object.assign(process.env, f.env, { TALKING_STICK_DATA_DIR: f.data, TALKING_STICK_DISABLE_SKILL_SYNC: "1" });
  const liveness = systemProcessLiveness();
  if (mode === "preview") {
    await handleServerCommand(parseCommand(["server", "install", "--print", "--text"]),
      { homeDir: f.home, launchctl: f.launchctl, program: f.program, liveness });
    return;
  }
  installRenamedServer(f.root, {
    liveness, acquireLock: file =>
      acquireOwnerLock(file, { pid: process.pid, process_started_at: getCurrentProcessStartedAt() }, liveness)
  }, f.options);
}

function setup(f) {
  for (const dir of [f.data, f.old, path.dirname(f.previousPlist), path.dirname(f.logPath)]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(f.data, "supervisor.root.json"), JSON.stringify({ version: 1, root: f.old, id: f.root.id }));
  fs.writeFileSync(path.join(f.old, "root.json"), JSON.stringify({ version: 1, id: f.root.id, data_dir: f.data }));
  const store = new ServerStore(path.join(f.old, "supervisor.sqlite"));
  try {
    store.addWorker({ worker_id: "fixture", cwd: f.data, harness: "claude", env: [],
      permissions: { harness: "claude", mode: "default" } }, "human:fixture", "before");
  } finally { store.close(); }
  fs.writeFileSync(f.previousPlist, launchAgentPlist({ program: f.oldProgram, dataDir: f.data,
    logPath: f.logPath, stateBase: path.dirname(f.old) }).replace(LAUNCHD_LABEL, PREVIOUS_LAUNCHD_LABEL)
      .replace("TT_SERVER_STATE_DIR", "TT_SUPERVISOR_STATE_DIR"));
  fs.writeFileSync(f.standIn, `import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
if (process.argv.includes("--help")) {
  console.log("tt supervisor run");
  process.exit(0);
}
const lock = path.join(process.argv.at(-1), "owner.lock");
const started = execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8" }).trim();
process.on("SIGTERM", () => { fs.unlinkSync(lock); process.exit(0); });
fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, process_started_at: started }));
setInterval(() => {}, 1000);
`);
  f.launchctl(["bootstrap", domain, f.previousPlist]);
  const owner = wait(() => {
    const record = readServerOwnerLock(path.join(f.old, "owner.lock"));
    return typeof record !== "string" && running(f.oldLabel) === String(record.pid) ? record : null;
  }, "previous scratch job never reported its owner");
  // Give the preview one exact live stand-in process to count.
  const live = new ServerStore(path.join(f.old, "supervisor.sqlite"));
  try { live.recordGeneration({ worker_id: "fixture", generation: 1, pid: owner.pid, pgid: null,
    process_started_at: owner.process_started_at, session_id: "fixture-thread", state: "idle", started_at: "before" }); }
  finally { live.close(); }
}

async function rehearse(mode) {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/ttlaunch-"));
  const f = fixture(base, mode);
  const child = phase => spawnSync(process.execPath, [self, "--step", base, phase],
    { encoding: "utf8", timeout: 45_000 });
  try {
    setup(f);
    if (mode === "success") {
      const result = child("preview");
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Boot out:.*com\.talking-stick\.supervisor/);
      assert.match(result.stdout, /Processes: 1 live, 0 unverified/);
      assert.match(result.stdout, /migrations 47 and 48/);
      assert.match(result.stdout, /\.before-keeper-server\.sqlite/);
      assert.ok(running(f.oldLabel));
      assert.equal(fs.existsSync(f.root.dir), false);
      console.log(result.stdout.split("\n").filter(line => /Boot out|Processes|State copy|Retire|Room DB/.test(line)).join("\n"));
    }
    const result = child(mode);
    if (mode === "rollback") {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /bootstrap/);
      wait(() => running(f.oldLabel), "previous scratch job did not restart");
      assert.equal(running(f.nextLabel), undefined);
      assert.equal(fs.existsSync(f.root.dir), false);
      console.log("ok - real launchctl refused the new plist and reloaded the previous scratch job");
      return;
    }
    if (mode === "interrupt") {
      assert.equal(result.signal, "SIGKILL", result.stderr);
      assert.ok(fs.existsSync(path.join(f.data, "server.cutover.json")));
      const retry = child("success");
      assert.equal(retry.status, 0, retry.stderr);
    } else assert.equal(result.status, 0, result.stderr);
    wait(() => running(f.nextLabel), "replacement scratch job never ran");
    assert.equal(loaded(f.oldLabel), false);
    assert.equal(fs.existsSync(f.previousPlist), false);
    assert.ok(fs.existsSync(f.nextPlist));
    assert.ok(fs.existsSync(path.join(f.root.dir, "server.sqlite")));
    console.log(`ok - real launchctl ${mode === "interrupt" ? "resumed after SIGKILL and " : ""}left exactly the replacement scratch job running`);
  } finally {
    for (const label of [f.nextLabel, f.oldLabel]) {
      try { launch(["bootout", `${domain}/${label}`]); }
      catch { /* Never loaded, or already retired. */ }
    }
    wait(() => !loaded(f.nextLabel) && !loaded(f.oldLabel), "scratch launchd jobs did not exit");
    fs.rmSync(base, { recursive: true, force: true });
  }
}

if (process.platform !== "darwin") throw new Error("This rehearsal requires macOS launchd.");
if (process.argv[2] === "--step") {
  const [base, mode] = process.argv.slice(3);
  assert.match(base, /^\/private\/tmp\/ttlaunch-[A-Za-z0-9]+$/);
  assert.equal(fs.realpathSync(base), base, "scratch path must not redirect");
  await runStep(base, mode);
} else {
  assert.equal(process.argv[2], "--real-launchd", "Pass --real-launchd to create disposable jobs.");
  launch(["print", domain]);
  for (const mode of ["success", "rollback", "interrupt"]) await rehearse(mode);
}
