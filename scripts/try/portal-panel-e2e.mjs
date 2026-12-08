// Real browser checks for the dense, isolated portal-orrery try scenario.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { agentBrowserScratchArgs } from "./chrome-launch.mjs";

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
const flags = ["--config", config, "--namespace", "dismiss", "--session", "p", "--headed", "false",
  ...agentBrowserScratchArgs(scratch)];
const chrome = process.env.ROOMS_TRY_CHROME;
if (chrome) flags.push("--executable-path", chrome);
const run = promisify(execFile);
const ab = async (...args) => (await run(browser, [...flags, ...args], { env, timeout: 20_000 })).stdout.trim();
const evalPage = async expr => JSON.parse(await ab("eval", expr));
const settleFrame = () => evalPage(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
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
  const panelSel = toggle === keeper ? ".keeper-open-panel" : ".archive-panel";
  if (width >= 900) {
    assert.equal(await evalPage(`(() => {
      const panel = document.querySelector(${str(panelSel)});
      const rect = panel.getBoundingClientRect();
      const hitTop = document.elementFromPoint(rect.left + 12, rect.top + 12);
      const hitBottom = document.elementFromPoint(rect.left + 12, rect.bottom - 12);
      return Boolean(hitTop && panel.contains(hitTop) && hitBottom && panel.contains(hitBottom));
    })()`), true);
  }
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

async function checkNeeds(width) {
  const summary = ".need.is-blocker button.need-summary";
  const answer = '.need.is-blocker [data-action="blocker.answer"]';
  const input = ".need.is-blocker textarea";
  await ab("wait", summary);
  assert.equal(await evalPage(`(() => {
    const row = document.querySelector(${str(summary)});
    const box = row.getBoundingClientRect();
    const glyph = row.querySelector("svg");
    return box.bottom <= innerHeight && box.top >= 0 &&
      row.contains(document.elementFromPoint(box.x + 12, box.y + box.height / 2)) &&
      glyph.getAttribute("aria-label") === "Blocker" &&
      !row.querySelector("button") && !row.innerText.includes("BLOCKER") &&
      (innerWidth >= 900 || box.top < document.querySelector("#stage").getBoundingClientRect().top);
  })()`), true);
  await ab("click", answer);
  assert.equal(await evalPage(`document.querySelector("#sheet").hidden && document.activeElement.matches(${str(input)}) && !document.querySelector(${str(answer)})`), true);
  await ab("press", "Shift+Enter");
  await ab("press", "Escape");
  assert.equal(await evalPage(`document.activeElement.matches(${str(answer)}) && !document.querySelector(${str(input)})`), true);

  await ab("focus", summary);
  await ab("press", "Enter");
  assert.equal(await evalPage(`!document.querySelector("#sheet").hidden &&
    document.querySelector("#sheet-title").innerText === "room" &&
    !document.querySelector("#sheet [data-action='blocker.answer']")`), true);
  await ab("click", key("room-needs"));
  assert.equal(await evalPage(`document.activeElement.matches(${str(summary)}) && document.querySelector("#sheet").hidden === (innerWidth < 900)`), true);
  if (width >= 900) await ab("click", "#sheet-close");
  console.log(`PASS ${width}px needs dock: visible row opens room, Answer stays in dock, sheet link focuses dock`);
  if (width === 800) {
    await ab("click", answer);
    await ab("fill", input, "Fixture answer from the needs dock.");
    await ab("press", "Enter");
    await ab("wait", "--fn", "!document.querySelector('.need.is-blocker')");
    assert.equal(await evalPage('document.querySelector("#sheet").hidden'), true);
    console.log("PASS needs dock: Enter resolved the scratch blocker without opening its room");
  }
}

async function checkRoomStartSlots(width) {
  const keys = await evalPage(`Array.from(document.querySelectorAll(".room-start-orb")).map(el => el.dataset.key)`);
  for (const required of ["room-start:desk", "room-start:spare", "room-start:unassigned"]) {
    assert.equal(keys.includes(required), true, `Missing start-room slot ${required} at ${width}px (saw ${keys.join(", ")})`);
  }
  if (process.env.PORTAL_ORRERY_DENSE !== "1") {
    assert.equal(await evalPage(`(() => {
      const slot = document.querySelector(${str(key("room-start:spare"))});
      const group = slot && slot.closest(".orbit-group");
      return Boolean(group && group.classList.contains("is-offline") && group.querySelectorAll(".room-orb").length === 0);
    })()`), true, "Expected spare to be an empty offline keeper ring");
  }
  for (const slotKey of keys) {
    const sel = key(slotKey);
    const expectedKeeper = slotKey === "room-start:unassigned" ? "" : slotKey.slice("room-start:".length);
    const hitCheck = await evalPage(`(() => {
      const slot = document.querySelector(${str(sel)});
      if (!slot) return { ok: false, reason: "missing" };
      if (window.innerWidth < 900) slot.scrollIntoView({ block: "center" });
      const rect = slot.getBoundingClientRect();
      const inView = rect.width > 0 && rect.height > 0 &&
        rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = Math.min(12, Math.max(0, rect.width / 2 - 4));
      const pts = [[cx, cy], [cx + dx, cy], [cx - dx, cy]];
      const hits = pts.map(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return { ok: Boolean(hit && slot.contains(hit)), tag: hit ? hit.tagName + "." + String(hit.className) : null, x: Math.round(x), y: Math.round(y) };
      });
      return { ok: inView && hits.every(h => h.ok), inView, hits };
    })()`);
    assert.equal(hitCheck.ok, true, `Hit-test failed for ${slotKey} at ${width}px: ${JSON.stringify(hitCheck)}`);
    await ab("click", sel);
    await settleFrame();
    const opened = await evalPage(`(() => {
      const panel = document.querySelector(".room-start-panel");
      const sheet = document.querySelector("#sheet");
      const selEl = document.querySelector(${str(key("room-start:keeper"))});
      const restrictedChip = document.querySelector(${str(key("room-start:restricted"))});
      const dupAccess = Boolean(restrictedChip && restrictedChip.classList.contains("room-start-chip") && panel && panel.textContent.includes("Full access"));
      return { open: Boolean(panel), sheetHidden: Boolean(sheet && sheet.hidden), keeper: selEl ? selEl.value : null, dupAccess };
    })()`);
    assert.deepEqual(opened, { open: true, sheetHidden: true, keeper: expectedKeeper, dupAccess: false },
      `Real click on ${slotKey} at ${width}px did not open Start room card cleanly`);
    await ab("press", "Escape");
    await settleFrame();
    assert.equal(await evalPage(`!document.querySelector(".room-start-panel") && document.querySelector("#sheet").hidden`), true,
      `Escape did not dismiss Start room card for ${slotKey} at ${width}px`);
  }
  console.log(`PASS ${width}px start-room slots (${keys.length}): elementFromPoint + real click + keeper default + Escape`);
}

async function verify(theme) {
  const portal = spawn(path.join(scratch, "bin", "rooms"), ["portal", "--theme", theme, "--no-open"],
    { stdio: "inherit" });
  const exited = once(portal, "exit");
  try {
    await ab("set", "viewport", "1280", "800");
    await ab("open", await waitForLaunch(portal));
    if (theme === "orrery") {
      const needs = process.env.PORTAL_NEEDS_E2E === "1";
      const panels = process.env.PORTAL_PANEL_E2E === "1";
      const startRooms = panels || process.env.PORTAL_START_ROOM_E2E === "1";
      await ab("wait", keeper);
      for (const [width, height] of [[1280, 600], [1280, 800], [1000, 800], [800, 800]]) {
        await ab("set", "viewport", String(width), String(height));
        await ab("wait", "--fn", `window.innerWidth === ${width} && window.innerHeight === ${height}`);
        await settleFrame();
        if (panels) {
          await checkPanel(keeper, key("keeper-open-panel:close"), width);
          await checkPanel(archive, key("archive-panel:close"), width);
        }
        if (startRooms) await checkRoomStartSlots(width);
        if (needs && height === 800) await checkNeeds(width);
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
if (process.env.PORTAL_PANEL_E2E === "1") await verify("lens");
