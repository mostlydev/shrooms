// Checks "Restart portal" against a real, throwaway portal process: first by speaking the
// page's protocol, then, with PORTAL_RESTART_BROWSER=1, with a real page in headless Chrome.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const scratch = fs.realpathSync(process.env.TRY_WORK ?? "");
assert.match(scratch, /^(?:\/private)?\/tmp\/shrooms-try-[^/]+$/);
const clone = fs.realpathSync(process.env.TRY_CLONE ?? "");
assert.equal(clone, path.join(scratch, "clone"), "restart rehearsal must mutate only the scratch checkout");
assert.equal(fs.realpathSync(process.env.TALKING_STICK_DATA_DIR), path.join(scratch, "data"));
const stamp = path.join(clone, "dist", "build.json");
const original = fs.readFileSync(stamp, "utf8");
const entry = path.join(clone, "dist", "cli.js");
const originalEntry = fs.readFileSync(entry, "utf8");
const breakBuild = () => fs.writeFileSync(entry, originalEntry + "\nconst = broken;\n");
const repairBuild = () => fs.writeFileSync(entry, originalEntry);
const launchDir = path.join(scratch, "data", "portal-launch");
const launchFiles = () => fs.existsSync(launchDir) ? fs.readdirSync(launchDir).filter(name => /^launch-[a-f0-9]+\.html$/.test(name)) : [];

if (process.env.PORTAL_RESTART_BROWSER === "1") {
  await browserCheck();
  process.exit(0);
}

let output = "";
const portal = spawn(path.join(scratch, "bin", "rooms"), ["portal", "--theme", "orrery", "--no-open"],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TT_DISABLE_PORTAL_OPEN: "1" } });
portal.stdout.on("data", chunk => { output += chunk; });
portal.stderr.on("data", chunk => { output += chunk; });
const exited = once(portal, "exit");

async function until(what, read, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const value = await read();
      if (value) return value;
    } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.\n${output}`);
    await pause(100);
  }
}

try {
  const file = await until("the launch file", () => launchFiles()[0]);
  const html = fs.readFileSync(path.join(launchDir, file), "utf8");
  const origin = /action="(http:\/\/127\.0\.0\.1:\d+)\/launch"/.exec(html)[1];
  const code = /name="code" value="([a-f0-9]+)"/.exec(html)[1];
  const launched = await fetch(`${origin}/launch`, { method: "POST", headers: { Origin: "null",
    "Content-Type": "application/x-www-form-urlencoded" }, body: `code=${code}` });
  assert.equal(launched.status, 200);
  const token = /"rooms\.portal\.token", "([a-f0-9]{64})"/.exec(await launched.text())[1];
  const headers = { "X-Portal-Token": token };
  const get = async route => {
    const response = await fetch(`${origin}${route}`, { headers });
    assert.equal(response.status, 200, `${route} answered ${response.status}`);
    return response.json();
  };
  const act = (args, id, confirmed = true) => fetch(`${origin}/api/v1/actions/portal.restart`, { method: "POST",
    headers: { ...headers, Origin: origin, "Content-Type": "application/json", "X-Portal-Theme": "orrery" },
    body: JSON.stringify({ request_id: id, args, ...(confirmed ? { confirmed: true } : {}) }) });

  const before = await get("/api/v1/snapshot");
  const meta = await get("/api/v1/meta");
  assert.equal(before.portal.build.id, meta.build.id);
  assert.equal(before.portal.disk_build, null, "a fresh portal runs the build on disk");
  assert.deepEqual(before.portal.menu.map(item => item.action), ["portal.restart"]);
  assert.ok(meta.catalogue.actions.some(action => action.name === "portal.restart" && action.confirm === true));
  console.log(`PASS started on ${before.portal.build.label} at ${origin}`);

  // Unconfirmed restart is refused.
  const unconfirmed = await act({ build: before.portal.build.id }, "try-unconfirmed", false);
  assert.equal(unconfirmed.status, 409, "an unconfirmed restart is refused");
  assert.equal((await unconfirmed.json()).code, "confirmation_required");
  assert.equal((await get("/api/v1/snapshot")).launch, before.launch, "the unconfirmed restart did not restart anything");

  // A newer build lands on disk, as a deploy would leave it.
  fs.writeFileSync(stamp, `${JSON.stringify({ ...JSON.parse(original), built_at: new Date(Date.now() + 1000).toISOString() }, null, 2)}\n`);
  const offered = await until("the newer build to show", async () => {
    const snapshot = await get("/api/v1/snapshot");
    return snapshot.portal.disk_build ? snapshot : null;
  });
  const item = offered.portal.menu[0];
  assert.equal(item.args.build, offered.portal.disk_build.id);
  assert.notEqual(offered.portal.disk_build.id, offered.portal.build.id);
  console.log("PASS a different build on disk is shown with a Restart portal action");

  const refused = await act({ build: before.portal.build.id }, "try-stale-1");
  assert.equal(refused.status, 400, "a restart onto a build no longer on disk is refused");
  assert.equal((await get("/api/v1/snapshot")).launch, before.launch, "the refused restart did not restart anything");

  const filesBefore = launchFiles().length;
  breakBuild();
  try {
    const failed = await act(item.args, "try-broken");
    assert.equal(failed.status, 409);
    const failure = await failed.json();
    assert.equal(failure.ok, false);
    assert.match(failure.message, /still running/);
    assert.equal((await get("/api/v1/snapshot")).launch, before.launch);
    assert.equal(portal.exitCode, null);
    assert.equal(launchFiles().length, filesBefore);
    console.log("PASS a syntax error on disk returns a restart error and the old portal still serves on the same port");
  } finally { repairBuild(); }

  // Slow only the new child so there is time to send an independent restart
  // while it is still loading. The old child's code is already in memory.
  const waiting = path.join(scratch, "restart-preflight-waiting");
  const proceed = path.join(scratch, "restart-preflight-proceed");
  const gate = `{
    const { writeFileSync, existsSync } = await import("node:fs");
    writeFileSync(${JSON.stringify(waiting)}, "");
    while (!existsSync(${JSON.stringify(proceed)})) await new Promise(resolve => setTimeout(resolve, 25));
  }\n`;
  fs.writeFileSync(entry, originalEntry.replace(/^(#![^\n]*\n)?/, head => head + gate));
  const acceptedRequest = act(item.args, "try-restart-1");
  try {
    await until("the candidate to begin startup", () => fs.existsSync(waiting));
    assert.equal((await get("/api/v1/snapshot")).launch, before.launch);
    const duplicate = await act(item.args, "try-concurrent-restart");
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).code, "portal_restart_in_progress");
  } finally {
    fs.writeFileSync(proceed, "");
  }
  const accepted = await acceptedRequest;
  repairBuild();
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).result.restarting, true);
  const after = await until("the portal to come back on the same port with the same token", async () => {
    const snapshot = await get("/api/v1/snapshot");
    return snapshot.launch !== before.launch ? snapshot : null;
  });
  assert.equal(after.portal.build.id, item.args.build, "the restarted portal runs the build that was on disk");
  assert.equal(after.portal.disk_build, null);
  assert.equal((await get("/api/v1/meta")).build.id, item.args.build);
  assert.equal(launchFiles().length <= filesBefore, true, "a restart writes no new launch file");
  assert.equal(portal.exitCode, null, "the process in the terminal is still the one the operator started");
  await until("the terminal to report the restart", () => /Portal restarted on .* still on http:\/\/127\.0\.0\.1:\d+/.test(output));
  assert.equal(new URL(origin).port, /still on http:\/\/127\.0\.0\.1:(\d+)/.exec(output)[1]);
  console.log(`PASS Restart portal: same port ${new URL(origin).port}, same session token, new portal process on the build from disk`);

  // A second restart works the same way, so restarts can be repeated.
  const again = await act({ build: after.portal.build.id }, "try-restart-2");
  assert.equal(again.status, 200);
  await until("the second restart", async () => (await get("/api/v1/snapshot")).launch !== after.launch);
  console.log("PASS a second restart also kept the port and token");

  portal.kill("SIGTERM");
  const [exitCode] = await exited;
  await assert.rejects(fetch(`${origin}/api/v1/meta`, { headers }), "the port is closed once the portal is stopped");
  console.log(`PASS stopping the terminal process stopped the portal (exit ${exitCode})`);

  // Lose the parent just after the child has installed its startup receiver.
  // Without the early disconnect hook this waits for startup or lingers.
  const disconnected = spawn(process.execPath, [entry, "portal", "--no-open"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, TT_PORTAL_CHILD: "1" }
  });
  const disconnectedExit = once(disconnected, "exit");
  try {
    let ready = false;
    disconnected.on("message", message => { if (message?.type === "ready") ready = true; });
    await until("the child to await its startup settings", () => ready, 5000);
    disconnected.disconnect();
    await until("the disconnected child to exit", () => disconnected.exitCode !== null, 3000);
    assert.equal((await disconnectedExit)[0], 0);
    console.log("PASS losing the parent while waiting for startup stopped the child");
  } finally {
    if (disconnected.exitCode === null && disconnected.signalCode === null) disconnected.kill("SIGKILL");
    await disconnectedExit;
  }
} finally {
  repairBuild();
  fs.writeFileSync(stamp, original);
  if (portal.exitCode === null && portal.signalCode === null) { portal.kill("SIGKILL"); await exited; }
}

// A real page: the build is shown in the bottom-left, a newer build on disk renames the button,
// clicking asks one confirmation (Cancel does nothing; confirming restarts the portal), and the page comes back by itself.
async function browserCheck() {
  const browser = process.env.ROOMS_TRY_BROWSER || "agent-browser";
  const config = path.join(scratch, "portal-restart-browser.json");
  fs.writeFileSync(config, "{}", { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_BROWSER_")));
  const sockets = path.join(scratch, "b");
  fs.mkdirSync(sockets, { mode: 0o700 });
  env.AGENT_BROWSER_SOCKET_DIR = sockets;
  const chromeProfile = path.join(scratch, "chrome-profile");
  fs.mkdirSync(chromeProfile, { recursive: true, mode: 0o700 });
  fs.chmodSync(chromeProfile, 0o700);
  const flags = ["--config", config, "--namespace", "restart", "--session", "p", "--headed", "false",
    "--args", "--use-mock-keychain,--password-store=basic", "--profile", chromeProfile];
  if (process.env.ROOMS_TRY_CHROME) flags.push("--executable-path", process.env.ROOMS_TRY_CHROME);
  const run = promisify(execFile);
  const ab = async (...args) => (await run(browser, [...flags, ...args], { env, timeout: 20_000 })).stdout.trim();
  const evalPage = async expr => JSON.parse(await ab("eval", expr));
  const label = `(document.querySelector('[data-key="portal-build:label"]')?.textContent ?? null)`;
  const button = `(document.querySelector('[data-key="portal-build:restart"]')?.textContent ?? null)`;
  const waitPage = async (what, expr, ms = 20_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      let value = null;
      try { value = await evalPage(expr); } catch { /* the page is loading */ }
      if (value) return value;
      if (Date.now() > deadline) {
        let seen = "";
        try { seen = await evalPage(`document.getElementById("portal-build").outerHTML + " | " + document.getElementById("status").textContent`); } catch { /* no page */ }
        throw new Error(`Timed out waiting for ${what}.\nPage: ${seen}\n${log}`);
      }
      await pause(200);
    }
  };

  let log = "";
  const child = spawn(path.join(scratch, "bin", "rooms"), ["portal", "--theme", "orrery", "--no-open"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TT_DISABLE_PORTAL_OPEN: "1" } });
  child.stdout.on("data", chunk => { log += chunk; });
  child.stderr.on("data", chunk => { log += chunk; });
  const gone = once(child, "exit");
  try {
    let file;
    for (let i = 0; i < 100 && !file; i++) { file = launchFiles()[0]; if (!file) await pause(100); }
    assert.ok(file, `The scratch portal did not create a launch file.\n${log}`);
    await ab("open", pathToFileURL(path.join(launchDir, file)).href);
    const first = await waitPage("the build label", label);
    const address = await evalPage("location.href");
    assert.equal(await evalPage(`document.getElementById("portal-version")?.textContent ?? null`), first);
    assert.equal(await waitPage("the restart button", button), "Restart portal");
    console.log(`PASS browser: bottom-left shows ${first} and header shows Restart portal`);

    // Cancel closes the confirmation without restarting.
    await evalPage("(window.__beforeRestart = true)");
    await ab("click", '[data-key="portal-build:restart"]');
    await waitPage("the restart confirmation", `document.querySelector(".portal-confirm")?.textContent?.includes("Restart the portal?")`);
    await ab("click", '[data-key="portal-build:restart-cancel"]');
    await waitPage("the restart confirmation to close", `!document.querySelector(".portal-confirm")`);
    assert.equal(await evalPage("window.__beforeRestart === true"), true);
    assert.equal((log.match(/Portal restarted on/g) ?? []).length, 0);
    console.log("PASS browser: Restart portal asks one confirmation and Cancel leaves the portal running");

    const next = { ...JSON.parse(original), commit: "c0ffee".padEnd(40, "0"), modified: false, built_at: new Date(Date.now() + 1000).toISOString() };
    fs.writeFileSync(stamp, `${JSON.stringify(next, null, 2)}\n`);
    const named = await waitPage("the button to name the newer build", `(${button} || "").startsWith("Restart on ") ? ${button} : null`);
    assert.equal(named, `Restart on ${next.version} · c0ffee0`);
    console.log(`PASS browser: a newer build on disk turns the button into "${named}"`);

    await evalPage("(window.__beforeRestart = true)");
    breakBuild();
    try {
      await ab("click", '[data-key="portal-build:restart"]');
      await waitPage("the restart confirmation", `Boolean(document.querySelector('[data-key="portal-build:restart-confirm"]'))`);
      await ab("click", '[data-key="portal-build:restart-confirm"]');
      await waitPage("the failed build error", `document.querySelector(".portal-build-note")?.textContent?.includes("still running")`);
      assert.equal(await evalPage("window.__beforeRestart === true"), true);
      assert.equal(await evalPage("location.href"), address);
      console.log("PASS browser: a broken build shows the error beside Restart and keeps the old page connected");
    } finally { repairBuild(); }

    await ab("click", '[data-key="portal-build:restart"]');
    await waitPage("the restart confirmation", `Boolean(document.querySelector('[data-key="portal-build:restart-confirm"]'))`);
    await ab("click", '[data-key="portal-build:restart-confirm"]');
    // The mark dies with the old page, so its absence means the page loaded again.
    await waitPage("the page to load again on the new build",
      `window.__beforeRestart !== true && ${label} === ${JSON.stringify(`${next.version} · c0ffee0`)} && ${button} === "Restart portal"`);
    assert.equal(await evalPage("location.href"), address, "the address did not change");
    assert.equal(await waitPage("the connection", `document.getElementById("status").className.includes("is-live")`), true);
    assert.equal(launchFiles().length, 0, "no new launch file was needed");
    assert.match(log, /Portal restarted on .*c0ffee0.* still on http:\/\/127\.0\.0\.1:\d+/);
    console.log("PASS browser: confirmed restart loaded the page again at the same address, live, on the new build");

    // On the same build the page stays as it is: only the connection is renewed.
    await evalPage("(window.__beforeRestart = true)");
    await ab("click", '[data-key="portal-build:restart"]');
    await waitPage("the restart confirmation", `Boolean(document.querySelector('[data-key="portal-build:restart-confirm"]'))`);
    await ab("click", '[data-key="portal-build:restart-confirm"]');
    const deadline = Date.now() + 20_000;
    while ((log.match(/Portal restarted on/g) ?? []).length < 2) {
      if (Date.now() > deadline) throw new Error(`The second restart did not happen.\n${log}`);
      await pause(200);
    }
    await waitPage("the page to go live again", `document.getElementById("status").className.includes("is-live") && ${button} === "Restart portal"`);
    assert.equal(await evalPage("window.__beforeRestart === true"), true, "a restart on the same build keeps the page");
    console.log("PASS browser: a restart on the same build kept the page and renewed its connection");
  } finally {
    fs.writeFileSync(stamp, original);
    try { await ab("close"); } catch { /* already closed */ }
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await gone; }
  }
}
