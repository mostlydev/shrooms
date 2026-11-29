// Imported by rehearse-standalone.mjs --upgrade. All live work is simulated.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export async function rehearseServerUpgrade(nextBinary, previousBinary) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/tt-upgrade-"));
  const home = path.join(root, "home");
  const project = path.join(root, "room");
  const data = path.join(root, "data");
  const bin = path.join(home, "bin");
  const install = path.join(home, "install");
  const old = path.join(install, "releases", "old");
  const next = path.join(install, "releases", "next");
  const jobs = path.join(root, "jobs");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(TT_|TALKING_STICK_|CLAUDE|CODEX_|GROK_|CMUX_|ANTIGRAVITY_|OPENCODE|HERDR_)/.test(key))),
    HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: path.join(home, "state"),
    TALKING_STICK_DATA_DIR: data, TALKING_STICK_DISABLE_SKILL_SYNC: "1", TALKING_STICK_DISABLE_SKILLER: "1",
    TT_NO_AUTO_UPDATE: "1", TT_DISABLE_KEEPER_PROMPTS: "1", TT_DISABLE_OVERSEER_PROMPTS: "1",
    TT_SUPERVISOR_STATE_DIR: path.join(root, "prior-state"), TT_SERVER_STATE_DIR: path.join(root, "next-state"),
    PATH: `${bin}:${process.env.PATH}`, FIXTURE_JOBS: jobs
  };
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const invoke = (tt, args) => execFileSync(tt, args, { cwd: project, env, encoding: "utf8", timeout: 30_000 });
  const xmlString = value => `<string>${value.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string>`;
  let oldDaemon;
  let oldDaemonExited;
  try {
    for (const dir of [home, project, data, bin, jobs]) fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.dirname(old), { recursive: true });
    const npm = path.basename(previousBinary) === "cli.js";
    const previousRoot = npm ? path.dirname(path.dirname(previousBinary)) : path.dirname(previousBinary);
    fs.cpSync(previousRoot, old, { recursive: true, filter: source => !source.endsWith(".tar.gz") });
    fs.cpSync(path.dirname(nextBinary), next, { recursive: true, filter: source => !source.endsWith(".tar.gz") });
    const priorTt = path.join(old, path.relative(previousRoot, previousBinary));
    const nextTt = path.join(next, path.basename(nextBinary));
    const current = path.join(install, "current");
    fs.symlinkSync(old, current, "dir");

    // Simulate the loaded job state; never call the machine's launchctl.
    fs.writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh
set -eu
case "$1" in
  print) label=${"$"}{2##*/}; test -f "$FIXTURE_JOBS/$label" ;;
  bootout)
    label=${"$"}{2##*/}
    test -f "$FIXTURE_JOBS/$label"
    unlink "$FIXTURE_JOBS/$label"
    if [ -f "$FIXTURE_JOBS/fixture-pid" ]; then kill -TERM "$(cat "$FIXTURE_JOBS/fixture-pid")"; fi
    ;;
  bootstrap)
    test ! -f "$FIXTURE_JOBS/com.talking-stick.supervisor"
    grep -q '<string>com.talking-stick.server</string>' "$3"
    touch "$FIXTURE_JOBS/com.talking-stick.server"
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    execFileSync("git", ["init", "-q", project], { env });
    const version = invoke(priorTt, ["--version", "--json"]);
    const joined = JSON.parse(invoke(priorTt, ["join", "--agent", "human:fixture", "--json"]));
    let mode = "no worker service";
    if (process.platform === "darwin" && !npm && !version.includes("0.23.")) {
      invoke(priorTt, ["supervisor", "add", "rehearsal", "--harness", "claude", "--cwd", project, "--restricted", "--json"]);
      invoke(priorTt, ["supervisor", "stop", "rehearsal", "--json"]);
      const priorMarker = JSON.parse(fs.readFileSync(path.join(data, "supervisor.root.json"), "utf8"));
      const agents = path.join(home, "Library", "LaunchAgents");
      fs.mkdirSync(agents, { recursive: true });
      const oldLabel = "com.talking-stick.supervisor";
      fs.writeFileSync(path.join(agents, `${oldLabel}.plist`),
        `<plist><dict><key>Label</key>${xmlString(oldLabel)}
<key>ProgramArguments</key><array>${[path.join(current, path.basename(priorTt)), "supervisor", "run"].map(xmlString).join("")}</array>
<key>EnvironmentVariables</key><dict><key>TALKING_STICK_DATA_DIR</key>${xmlString(data)}
<key>TT_SUPERVISOR_STATE_DIR</key>${xmlString(path.dirname(priorMarker.root))}
<key>PATH</key>${xmlString(env.PATH)}</dict></dict></plist>`);
      mode = version.includes("0.43.0") ? "unloaded job" : "loaded job";
      if (mode === "loaded job") {
        oldDaemon = spawn(priorTt, ["supervisor", "run"], { cwd: project, env, stdio: "ignore" });
        oldDaemonExited = new Promise((resolve, reject) => {
          oldDaemon.once("error", reject);
          oldDaemon.once("exit", resolve);
        });
        const socket = path.join(priorMarker.root, "intake.sock");
        for (let n = 0; n < 300 && !fs.existsSync(socket) && oldDaemon.exitCode === null; n++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        check(fs.existsSync(socket), "previous isolated daemon did not start");
        fs.writeFileSync(path.join(jobs, oldLabel), "");
        fs.writeFileSync(path.join(jobs, "fixture-pid"), String(oldDaemon.pid));
      }
    }
    const userTt = path.join(bin, "tt");
    const release = path.join(root, "release");
    fs.mkdirSync(release);
    const suffix = `${process.platform}_${process.arch}.tar.gz`;
    const archive = `talking-stick_0.44.0_${suffix}`;
    execFileSync("tar", ["-czf", path.join(release, archive), "-C", next, "tt", "package.json", "skills", "scripts"], { env });
    const digest = createHash("sha256").update(fs.readFileSync(path.join(release, archive))).digest("hex");
    fs.writeFileSync(path.join(release, "checksums.txt"), `${digest}  ${archive}\n`);
    env.TALKING_STICK_RELEASE_BASE_URL = `file://${release}`;
    fs.symlinkSync(priorTt, userTt);
    fs.writeFileSync(path.join(install, "install-receipt"), `bin_dir=${bin}\n`);
    if (npm) {
      execFileSync("sh", [path.join(next, "scripts", "install.sh"), "--bin-dir", bin, "--install-dir", install, "--no-remove-npm"],
        { cwd: project, env, stdio: "pipe", timeout: 60_000 });
    } else {
      // Exercise the old binary and the installer shipped with that release.
      invoke(priorTt, ["self-update"]);
    }
    if (oldDaemonExited) await oldDaemonExited;
    const upgraded = JSON.parse(invoke(userTt, ["state", "--agent", "human:fixture", "--json"]));
    check(upgraded.room.room_id === joined.room_id, "room identity changed on upgrade");
    if (mode !== "no worker service") {
      const state = JSON.parse(invoke(userTt, ["server", "status", "--json"]));
      check(state.workers.some(row => row.worker_id === "rehearsal" && row.desired === "stopped"),
        "worker record or stopped intent was lost");
      check(!fs.existsSync(path.join(jobs, "com.talking-stick.supervisor")), "old label is still loaded");
      check(fs.existsSync(path.join(jobs, "com.talking-stick.server")) === (mode === "loaded job"),
        "the new service did not preserve whether the old service was loaded");
    }
    invoke(userTt, ["post-install", "--bin-dir", bin]);
    const oldVersion = JSON.parse(fs.readFileSync(path.join(old, "package.json"), "utf8")).version;
    console.log(`ok - ${oldVersion}${npm ? " npm" : ""} upgrade (${mode}) preserves room state and can be rerun`);
  } finally {
    if (oldDaemon && oldDaemon.exitCode === null && oldDaemon.signalCode === null) {
      oldDaemon.kill("SIGTERM");
      await oldDaemonExited;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
