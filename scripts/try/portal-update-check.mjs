// Checks "Update and restart" against a throwaway checkout, a real portal and a real scratch
// rooms server. Only the service restart is stood in for: this check stops and starts the
// scratch server where the product asks launchd to.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const scratch = fs.realpathSync(process.env.TRY_WORK ?? "");
assert.match(scratch, /^(?:\/private)?\/tmp\/shrooms-try-[^/]+$/);
const clone = fs.realpathSync(process.env.TRY_CLONE ?? "");
const dataDir = fs.realpathSync(process.env.TALKING_STICK_DATA_DIR);
assert.equal(dataDir, path.join(scratch, "data"));
assert.equal(fs.realpathSync(process.env.TT_SERVER_STATE_DIR), path.join(scratch, "server"));

const load = file => import(pathToFileURL(path.join(clone, "dist", file)).href);
const { createPortalServer } = await load("portal/server.js");
const { PortalUpdater } = await load("portal/update.js");
const { resolveBuiltinThemeByName } = await load("portal/theme.js");
const { inspectServerState } = await load("server/root.js");
const { readServerBuild } = await load("server/snapshot.js");
const { readBuildInfo } = await load("build-info.js");

// ── A checkout of this tree with a remote of its own ──────────────────────
const base = path.join(scratch, "update");
const remote = path.join(base, "remote.git");
const source = path.join(base, "source");
const checkout = path.join(base, "checkout");
const git = (cwd, ...args) => execFileSync("git",
  ["-c", "user.name=try", "-c", "user.email=try@example.invalid", "-c", "init.defaultBranch=master", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
fs.mkdirSync(remote, { recursive: true });
fs.mkdirSync(source);
git(remote, "init", "-q", "--bare");
const archive = path.join(base, "tree.tar");
git(clone, "archive", "--format=tar", "-o", archive, "HEAD");
execFileSync("tar", ["-xf", archive, "-C", source]);
fs.rmSync(archive);
git(source, "init", "-q");
git(source, "add", "-A");
git(source, "commit", "-q", "-m", "Base");
git(source, "remote", "add", "origin", remote);
git(source, "push", "-q", "-u", "origin", "master");
git(base, "clone", "-q", remote, checkout);
// The dependencies and the build are this tree's own: the same files a fresh install and build would make.
fs.symlinkSync(path.join(clone, "node_modules"), path.join(checkout, "node_modules"), "dir");
fs.cpSync(path.join(clone, "dist"), path.join(checkout, "dist"), { recursive: true });
execFileSync(process.execPath, ["scripts/stamp-build.cjs"], { cwd: checkout, stdio: "ignore" });
const head = () => git(checkout, "rev-parse", "HEAD");
const publish = (subject, change) => {
  change();
  git(source, "add", "-A");
  git(source, "commit", "-q", "-m", subject);
  git(source, "push", "-q", "origin", "master");
  return git(source, "rev-parse", "HEAD");
};
const short = commit => commit.slice(0, 7);

// ── The scratch rooms server, run from that checkout ──────────────────────
const cli = path.join(checkout, "dist", "cli.js");
let server = null;
let serverLog = "";
let comesBack = true;
let restarts = 0;
function startServer() {
  const child = spawn(process.execPath, [cli, "server", "run"], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  child.stdout.on("data", chunk => { serverLog += chunk; });
  child.stderr.on("data", chunk => { serverLog += chunk; });
  server = { child, gone: once(child, "exit") };
}
async function stopServer() {
  if (!server) return;
  const { child, gone } = server;
  server = null;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await gone;
}
const running = () => {
  const state = inspectServerState(dataDir);
  return state.kind === "ready" ? readServerBuild(state.root.dir) : null;
};
async function until(what, read, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      if (error?.fatal) throw error;
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.\n${serverLog.slice(-2000)}`);
    await pause(150);
  }
}

let portalRestarts = 0;
let portal = null;
try {
  startServer();
  const first = await until("the scratch server to say which build it runs", running);
  assert.equal(first.build.commit, head());

  const updater = new PortalUpdater({
    root: checkout, dataDir, platform: "darwin", serverWaitMs: 12_000, pollMs: 200,
    restartPortal: () => { portalRestarts++; },
    // Where the product reads the installed service and asks launchd to restart it.
    readServerProgram: () => [process.execPath, cli, "server", "run"],
    restartServer: async () => {
      restarts++;
      await stopServer();
      if (comesBack) startServer();
      comesBack = true;
    }
  });
  portal = await createPortalServer({ dataDir, theme: resolveBuiltinThemeByName("orrery"), restart: () => {}, updater,
    build: readBuildInfo(checkout), readDiskBuild: () => readBuildInfo(checkout),
    ...(process.env.PORTAL_UPDATE_BROWSER === "1" ? { updateCheckInitialDelayMs: 50, updateCheckIntervalMs: 300 } : {}) });
  const origin = portal.url.replace(/\/$/, "");
  const headers = { "X-Portal-Token": portal.token };
  const view = async () => {
    const response = await fetch(`${origin}/api/v1/snapshot`, { headers });
    assert.equal(response.status, 200);
    return (await response.json()).portal.update;
  };
  let request = 0;
  const act = async (name, args, confirmed = false) => {
    const response = await fetch(`${origin}/api/v1/actions/${name}`, { method: "POST",
      headers: { ...headers, Origin: origin, "Content-Type": "application/json", "X-Portal-Theme": "orrery" },
      body: JSON.stringify({ request_id: `try-update-${++request}`, args, ...(confirmed ? { confirmed: true } : {}) }) });
    return { status: response.status, body: await response.json() };
  };
  const phase = (wanted, ms) => until(`the update to be ${wanted}`, async () => {
    const now = await view();
    if (now.phase !== wanted && now.phase === "failed" && wanted !== "failed") throw Object.assign(new Error(`${now.message}\n${now.log}`), { fatal: true });
    return now.phase === wanted ? now : null;
  }, ms);

  if (process.env.PORTAL_UPDATE_BROWSER === "1") {
    await browserCheck(first);
  } else {
    await protocolCheck(first);
  }

  async function protocolCheck(first) {
    const from = head();
    const idle = await view();
    assert.equal(idle.phase, "idle");
    assert.deepEqual(idle.menu.map(item => [item.action, item.enabled]), [["portal.update.check", true]]);
    assert.deepEqual((await act("portal.update.check", {})).body.result, { phase: "current", message: `Up to date at ${short(from)}.` });
    console.log(`PASS the portal offers an update check; the checkout is up to date at ${short(from)}`);

    // 1. A new commit: checked, built apart, installed after a confirmation, server restarted onto it.
    const to = publish("Add a note", () => fs.writeFileSync(path.join(source, "docs", "try-update-note.md"), "A note.\n"));
    const found = (await act("portal.update.check", {})).body.result;
    assert.deepEqual(found, { phase: "available", message: "1 new commit on origin/master." });
    assert.deepEqual((await view()).subjects, ["Add a note"]);
    assert.equal((await act("portal.update.build", { to })).status, 200);
    const ready = await phase("ready", 300_000);
    assert.equal(head(), from, "building does not move the checkout");
    assert.equal(readBuildInfo(checkout).commit, from, "building does not touch the installed build");
    assert.equal(running().pid, first.pid, "building does not restart the server");
    assert.equal(restarts, 0);
    console.log(`PASS built ${short(to)} apart from the running build: checkout, installed build and server untouched`);

    const install = ready.menu.find(item => item.action === "portal.update.install");
    assert.match(install.note, /^No workers are running\. If the server does not come back/);
    assert.equal((await act("portal.update.install", install.args)).status, 409, "installing needs a confirmation");
    assert.equal((await act("portal.update.install", { ...install.args, confirm: "0".repeat(16) }, true)).status, 400);
    assert.equal(head(), from);
    assert.equal((await act("portal.update.install", install.args, true)).status, 200);
    const done = await phase("idle", 60_000);
    assert.equal(head(), to);
    assert.equal(readBuildInfo(checkout).commit, to);
    const second = running();
    assert.equal(second.build.commit, to, "the server runs the new build");
    assert.notEqual(second.pid, first.pid);
    assert.equal(restarts, 1);
    assert.equal(portalRestarts, 1, "the portal is restarted after the server");
    assert.deepEqual({ ok: done.last.ok, from: done.last.from, to: done.last.to }, { ok: true, from, to });
    const status = execFileSync(process.execPath, [cli, "server", "status"], { encoding: "utf8", env: process.env });
    assert.match(status, new RegExp(`Server build: \\S+ · ${short(to)}`));
    assert.match(status, new RegExp(`Last update from the portal: Updated from ${short(from)} to ${short(to)}\\.`));
    console.log(`PASS installed ${short(to)} after one confirmation: server restarted onto it (pid ${first.pid} → ${second.pid}), ` +
      "portal restart asked for, tt server status shows the build and the result");

    // 2. A commit that does not compile: the error is shown and nothing running changes.
    const broken = publish("Break the build", () => fs.writeFileSync(path.join(source, "src", "try-broken.ts"), 'export const broken: number = "no";\n'));
    assert.equal((await act("portal.update.check", {})).body.result.phase, "available");
    assert.equal((await act("portal.update.build", { to: broken })).status, 200);
    const failed = await phase("failed", 300_000);
    assert.equal(failed.message, "npm run build failed.");
    assert.match(failed.log, /try-broken\.ts.*error TS2322/);
    assert.equal(head(), to);
    assert.equal(running().pid, second.pid);
    assert.equal(fs.existsSync(path.join(checkout, ".git", "rooms-update", "candidate")), false, "a failed build is not kept");
    assert.deepEqual(failed.menu.map(item => item.action), ["portal.update.check"]);
    console.log("PASS a commit that does not compile: the compiler's error is shown, the running build and server are untouched");

    // 3. A server that does not come back on the new build: the earlier build is put back and started.
    const fixed = publish("Fix the build", () => fs.rmSync(path.join(source, "src", "try-broken.ts")));
    assert.deepEqual((await act("portal.update.check", {})).body.result, { phase: "available", message: "2 new commits on origin/master." });
    assert.equal((await act("portal.update.build", { to: fixed })).status, 200);
    const again = await phase("ready", 300_000);
    comesBack = false;
    assert.equal((await act("portal.update.install", again.menu[0].args, true)).status, 200);
    const back = await phase("failed", 90_000);
    assert.equal(back.message, "The rooms server did not come back on the new build. " +
      "The earlier build is back in place and the rooms server was restarted on it.");
    assert.equal(head(), to, "the checkout is back on the earlier commit");
    assert.equal(readBuildInfo(checkout).commit, to);
    assert.equal(git(checkout, "status", "--porcelain", "--untracked-files=no"), "");
    const third = running();
    assert.equal(third.build.commit, to, "the server runs the earlier build again");
    assert.notEqual(third.pid, second.pid);
    assert.equal(restarts, 3);
    assert.equal(portalRestarts, 1, "the portal is left alone when the update is undone");
    assert.equal(back.last.ok, false);
    console.log(`PASS a server that did not come back: ${short(fixed)} was undone, the server runs ${short(to)} again, the portal was left alone`);
  }

  // A real page: quiet background check hides Update while current, shows Update to <commit>
  // once upstream moves, asks one confirmation (Cancel leaves it untouched), and confirms to build+install+restart.
  async function browserCheck(first) {
    const browser = process.env.ROOMS_TRY_BROWSER || "agent-browser";
    const config = path.join(scratch, "portal-update-browser.json");
    fs.writeFileSync(config, "{}", { mode: 0o600 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_BROWSER_")));
    const sockets = path.join(scratch, "b");
    fs.mkdirSync(sockets, { mode: 0o700 });
    env.AGENT_BROWSER_SOCKET_DIR = sockets;
    const chromeProfile = path.join(scratch, "chrome-profile");
    fs.mkdirSync(chromeProfile, { recursive: true, mode: 0o700 });
    fs.chmodSync(chromeProfile, 0o700);
    const flags = ["--config", config, "--namespace", "update", "--session", "p", "--headed", "false",
      "--args", "--use-mock-keychain,--password-store=basic", "--profile", chromeProfile];
    if (process.env.ROOMS_TRY_CHROME) flags.push("--executable-path", process.env.ROOMS_TRY_CHROME);
    const run = promisify(execFile);
    const ab = async (...args) => (await run(browser, [...flags, ...args], { env, timeout: 20_000 })).stdout.trim();
    const evalPage = async expr => JSON.parse(await ab("eval", expr));
    const text = key => `(document.querySelector('[data-key="${key}"]')?.textContent ?? null)`;
    const confirmBox = `(document.querySelector(".portal-confirm")?.innerText ?? "")`;
    const waitPage = async (what, expr, ms = 20_000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        let value = null;
        try { value = await evalPage(expr); } catch { /* the page is loading */ }
        if (value) return value;
        if (Date.now() > deadline) {
          let seen = "";
          try { seen = await evalPage(`document.getElementById("portal-build").outerHTML`); } catch { /* no page */ }
          throw new Error(`Timed out waiting for ${what}.\nPage: ${seen}`);
        }
        await pause(250);
      }
    };
    const click = key => ab("click", `[data-key="${key}"]`);
    // PORTAL_UPDATE_SHOTS=<folder> keeps a picture of each step, for looking at the confirm itself.
    const shots = process.env.PORTAL_UPDATE_SHOTS;
    const shot = async name => { if (shots) await ab("screenshot", path.join(shots, `${name}.png`)); };
    try {
      const from = head();
      await ab("open", pathToFileURL(portal.launchFilePath).href);
      await waitPage("the portal to connect", `document.getElementById("status")?.className.includes("is-live")`);
      await phase("current", 10_000);
      await pause(300);
      assert.equal(await evalPage(text("portal-update:trigger")), null, "no Update button while up to date");
      assert.equal(await evalPage(`Boolean(document.querySelector(".portal-confirm"))`), false);
      console.log(`PASS browser: no Update button or panel while up to date at ${short(from)}`);

      const to = publish("Add a note", () => fs.writeFileSync(path.join(source, "docs", "try-update-note.md"), "A note.\n"));
      await waitPage("the Update button to appear after background check",
        `${text("portal-update:trigger")} === ${JSON.stringify(`Update to ${short(to)}`)}`, 20_000);
      await shot("offered");
      console.log(`PASS browser: quiet background check surfaced Update to ${short(to)}`);

      await click("portal-update:trigger");
      const question = await waitPage("the confirmation", `(${confirmBox}.includes("and restart the portal?") ? ${confirmBox} : null)`);
      assert.match(question, new RegExp(`Update to ${short(to)} and restart the portal\\?`));
      assert.match(question, new RegExp(`${short(from)} → ${short(to)} · 1 commit`));
      assert.match(question, /Add a note/);
      assert.match(question, /No workers are running\./);
      await shot("confirm");
      assert.equal(head(), from, "nothing is installed before the confirmation");

      await click("portal-update:cancel");
      await waitPage("the confirmation to close", `!document.querySelector(".portal-confirm")`);
      assert.equal(head(), from);
      assert.equal(running().pid, first.pid);
      console.log("PASS browser: Cancel closed the update confirmation without touching anything");

      await click("portal-update:trigger");
      await waitPage("the confirmation", `Boolean(document.querySelector('[data-key="portal-update:confirm"]'))`);
      await click("portal-update:confirm");
      await waitPage("the update progress state", `["Updating…", "Installing…"].includes(${text("portal-update:trigger")})`, 20_000);
      await shot("updating");
      await until("the update to finish", () => portalRestarts === 1, 300_000);
      assert.equal(head(), to);
      assert.equal(running().build.commit, to);
      assert.notEqual(running().pid, first.pid);
      await waitPage("the Update button to disappear once done", `${text("portal-update:trigger")} === null`, 20_000);
      await shot("result");
      console.log(`PASS browser: confirmed Update built, installed ${short(to)}, and restarted the server and portal`);
    } finally {
      try { await ab("close"); } catch { /* already closed */ }
    }
  }
} finally {
  if (portal) await portal.close();
  await stopServer();
}
console.log("PASS stopped the scratch portal and server");
