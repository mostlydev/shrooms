// Real browser checks for the dense, isolated portal-orrery try scenario.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const scratch = fs.realpathSync(process.env.TRY_WORK ?? "");
assert.match(scratch, /^(?:\/private)?\/tmp\/shrooms-try-[^/]+$/);
assert.equal(fs.realpathSync(process.cwd()), path.join(scratch, "room"));
for (const [key, dir] of [["HOME", "home"], ["TALKING_STICK_DATA_DIR", "data"], ["TT_SERVER_STATE_DIR", "server"]]) {
  assert.equal(fs.realpathSync(process.env[key]), path.join(scratch, dir));
}
assert.equal(process.env.TT_KEEPER_OPEN_REHEARSAL, "1");
const browser = process.env.ROOMS_TRY_BROWSER || "agent-browser";
const config = path.join(scratch, "portal-panel-browser.json");
fs.writeFileSync(config, "{}", { mode: 0o600 });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_BROWSER_")));
const sockets = path.join(scratch, "b");
fs.mkdirSync(sockets, { mode: 0o700 });
env.AGENT_BROWSER_SOCKET_DIR = sockets;
const flags = ["--config", config, "--namespace", "dismiss", "--session", "p", "--headed", "false"];
const chrome = process.env.ROOMS_TRY_CHROME;
if (chrome) flags.push("--executable-path", chrome);
const run = promisify(execFile);
const ab = async (...args) => (await run(browser, [...flags, ...args], { env, timeout: 20_000 })).stdout.trim();
const evalPage = async expr => JSON.parse(await ab("eval", expr));
const str = JSON.stringify;
const key = id => `[data-key="${id}"]`;
const keeper = key("keeper-plus");
const archive = key("archive:toggle");

async function waitForLaunch(child) {
  const folder = path.join(scratch, "data", "portal-launch");
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    const file = fs.existsSync(folder) && fs.readdirSync(folder).find(name => /^launch-[a-f0-9]+\.html$/.test(name));
    if (file) return pathToFileURL(path.join(folder, file)).href;
    await pause(100);
  }
  throw new Error("The scratch portal did not create a launch file");
}

async function checkPanel(toggle, close, width) {
  const check = async open => assert.equal(await evalPage(`document.querySelector(${str(toggle)}).getAttribute("aria-expanded") === "${open}"`), true);
  const focus = async () => assert.equal(await evalPage(`document.activeElement.matches(${str(toggle)})`), true);
  await ab("click", toggle);
  await check(true);
  assert.equal(await evalPage(`(() => { const r = document.querySelector(${str(close)}).getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })()`), true);
  await ab("click", close);
  await check(false);
  await focus();
  await ab("click", toggle);
  await ab("click", toggle);
  await check(false);
  await ab("focus", toggle);
  await ab("press", "Enter");
  await check(true);
  await ab("press", "Escape");
  await check(false);
  await focus();
  await ab("click", toggle);
  await ab("click", "#brand-glyph");
  await check(false);
  if (toggle === keeper) {
    await ab("click", toggle);
    await ab("fill", ".keeper-open-name", "unsaved-fixture-name");
    await ab("click", "#brand-glyph");
    await check(true);
    assert.equal(await evalPage('document.querySelector(".keeper-open-name").value'), "unsaved-fixture-name");
    await ab("fill", ".keeper-open-name", "");
    await ab("click", "#brand-glyph");
    await check(false);
  }
  console.log(`PASS ${width}px ${toggle === keeper ? "New keeper" : "Archived"}: close, toggle, Escape, outside`);
}

async function verify(theme) {
  const portal = spawn(path.join(scratch, "bin", "rooms"), ["portal", "--theme", theme, "--no-open"],
    { stdio: "inherit" });
  const exited = once(portal, "exit");
  try {
    await ab("set", "viewport", "1280", "800");
    await ab("open", await waitForLaunch(portal));
    if (theme === "orrery") {
      await ab("wait", keeper);
      for (const width of [1280, 1000, 800]) {
        await ab("set", "viewport", String(width), "800");
        await ab("wait", "--fn", `window.innerWidth === ${width}`);
        await checkPanel(keeper, key("keeper-open-panel:close"), width);
        await checkPanel(archive, key("archive-panel:close"), width);
      }
    } else {
      const toggle = '[data-focus-id="keeper-open|toggle"]';
      await ab("wait", toggle);
      await ab("click", toggle);
      await ab("click", '[data-focus-id="keeper-open|cancel"]');
      assert.equal(await evalPage(`document.activeElement.matches(${str(toggle)}) && document.activeElement.getAttribute("aria-expanded") === "false"`), true);
      console.log("PASS Lens: Cancel closes New keeper and returns focus");
    }
  } finally {
    try { await ab("close").catch(() => {}); } finally { portal.kill("SIGTERM"); await exited; }
  }
}

await verify("orrery");
await verify("lens");
