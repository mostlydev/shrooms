// Rehearses Orrery's held-delivery command chip and confirmed one-click
// worker.ack_reminder action against a real scratch rooms server, fake ACP
// worker, and portal server. Set PORTAL_HELD_DELIVERY_BROWSER=1 to also verify
// rendering (unbroken code chip) and inline confirmation in real Chrome.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";

const scratch = fs.realpathSync(process.env.TRY_WORK ?? "");
assert.match(scratch, /^(?:\/private)?\/tmp\/shrooms-try-[^/]+$/);
const clone = fs.realpathSync(process.env.TRY_CLONE ?? "");
const roomDir = fs.realpathSync(process.env.TRY_ROOM ?? "");
const dataDir = path.join(scratch, "data");
const serverDir = path.join(scratch, "server");
const homeDir = path.join(scratch, "home");
assert.equal(process.env.TALKING_STICK_DATA_DIR, dataDir);
assert.equal(process.env.TT_SERVER_STATE_DIR, serverDir);
assert.equal(process.env.HOME, homeDir);

const workerId = "held-delivery-codex-worker";
const cliEntry = path.join(clone, "dist", "cli.js");
const dist = pathToFileURL(path.join(clone, "dist") + path.sep).href;
const { TalkingStickService } = await import(dist + "service.js");
const { createSystemNativeWakeTransport } = await import(dist + "native-wake.js");
const { createPortalServer } = await import(dist + "portal/server.js");
const { resolveBuiltinThemeByName } = await import(dist + "portal/theme.js");
const { prepareServerRoot } = await import(dist + "server/root.js");
const { ServerStore, serverDatabasePath } = await import(dist + "server/state.js");

const runFile = promisify(execFile);
let daemonLog = "";
let daemon;
let portal;

async function until(what, read, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const value = await read();
      if (value) return value;
    } catch { /* wait */ }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}.\nDaemon log:\n${daemonLog}`);
    }
    await pause(100);
  }
}

try {
  // Seed room + managed fake ACP worker in scratch.
  const service = new TalkingStickService({ dataDir });
  let roomId;
  try {
    roomId = service.openRoom({ context_path: roomDir }).room_id;
  } finally {
    service.close();
  }
  const store = new ServerStore(serverDatabasePath(prepareServerRoot(dataDir).dir));
  try {
    store.addWorker({
      worker_id: workerId,
      cwd: roomDir,
      harness: "antigravity",
      env: [{ name: "AGY_EXECUTABLE", from: "literal", value: path.join(scratch, "bin", "agy") }],
      permissions: { harness: "antigravity", mode: "default" }
    }, "human:try-operator", new Date().toISOString());
  } finally {
    store.close();
  }

  daemon = spawn(process.execPath, [cliEntry, "server", "run"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env }
  });
  daemon.stdout.on("data", chunk => { daemonLog += chunk; });
  daemon.stderr.on("data", chunk => { daemonLog += chunk; });
  const daemonExit = once(daemon, "exit");

  await until("scratch server daemon and worker join", async () => {
    const status = await runFile(process.execPath, [cliEntry, "server", "status", "--json"], { env: process.env });
    const parsed = JSON.parse(status.stdout);
    const worker = parsed.workers?.find(entry => entry.worker_id === workerId);
    if (parsed.daemon !== "running" || worker?.generation?.state !== "idle") return null;
    const state = new TalkingStickService({ dataDir });
    try {
      const members = state.getRoomState({ room_id: roomId, read_only: true }).members;
      return members.some(member => member.agent_id.startsWith("agy:")) ? members.find(member => member.agent_id.startsWith("agy:")).agent_id : null;
    } finally {
      state.close();
    }
  });

  // Deliver one message that the worker leaves unacknowledged, then a second behind it.
  const sendDirect = async body => {
    const sender = new TalkingStickService({ dataDir, nativeWakeTransport: createSystemNativeWakeTransport() });
    try {
      sender.joinPath({ context_path: roomDir, agent_id: "human:try-operator" });
      const agentId = sender.getRoomState({ room_id: roomId, read_only: true }).members.find(m => m.agent_id.startsWith("agy:")).agent_id;
      await sender.sendMessageAndWake({ room_id: roomId, agent_id: "human:try-operator", to_agent_id: agentId, body });
      await sender.flushWakes(roomId);
    } finally {
      sender.close();
    }
  };

  await sendDirect("first-unacked-message");
  await until("first delivery to reach worker", () =>
    fs.existsSync(path.join(scratch, "worker-prompts.jsonl")) &&
    fs.readFileSync(path.join(scratch, "worker-prompts.jsonl"), "utf8").includes("first-unacked-message"));
  await sendDirect("held-follow-up-message");

  portal = await createPortalServer({
    dataDir,
    theme: resolveBuiltinThemeByName("orrery"),
    streamOptions: { eventPollMs: 50, modelPollMs: 100 }
  });
  const headers = { Origin: portal.url, "X-Portal-Token": portal.token, "Content-Type": "application/json" };
  const getJson = async route => {
    const res = await fetch(`${portal.url}${route}`, { headers: { "X-Portal-Token": portal.token } });
    assert.equal(res.status, 200, `${route} -> ${res.status}`);
    return res.json();
  };

  const meta = await getJson("/api/v1/meta");
  assert.ok(meta.catalogue.actions.some(action => action.name === "worker.ack_reminder" && action.confirm === true),
    "worker.ack_reminder must be declared with confirm: true");

  const heldNeed = await until("held_delivery need in portal snapshot", async () => {
    const snap = await getJson("/api/v1/snapshot");
    return snap.needs.find(entry => entry.kind === "held_delivery" && entry.subject_id === workerId) ?? null;
  });
  const token = heldNeed.held_delivery?.token;
  assert.ok(token, "held_delivery need must carry structured token");
  assert.equal(heldNeed.held_delivery?.room_id, roomId, "held_delivery need must bind exact room_id");
  const expectedCommand = `tt server steer ${workerId} "Run: tt ack ${token}"`;
  assert.equal(heldNeed.held_delivery.command, expectedCommand);
  assert.deepEqual(heldNeed.actions, ["worker.ack_reminder"]);
  console.log(`PASS snapshot: held_delivery need shows ${expectedCommand} with worker.ack_reminder`);

  // Cross-origin, unconfirmed, wrong room, and mismatched token are all refused before any steer is queued.
  const xorigin = await fetch(`${portal.url}/api/v1/actions/worker.ack_reminder`, {
    method: "POST",
    headers: { ...headers, Origin: "https://evil.example" },
    body: JSON.stringify({ request_id: "try-xorigin", args: { room_id: roomId, worker_id: workerId, token }, confirmed: true })
  });
  assert.equal(xorigin.status, 403);

  const unconfirmed = await fetch(`${portal.url}/api/v1/actions/worker.ack_reminder`, {
    method: "POST",
    headers,
    body: JSON.stringify({ request_id: "try-unconfirmed", args: { room_id: roomId, worker_id: workerId, token } })
  });
  assert.equal(unconfirmed.status, 409);
  assert.equal((await unconfirmed.json()).code, "confirmation_required");

  const wrongRoom = await fetch(`${portal.url}/api/v1/actions/worker.ack_reminder`, {
    method: "POST",
    headers,
    body: JSON.stringify({ request_id: "try-wrong-room", args: { room_id: "wrong-room-id", worker_id: workerId, token }, confirmed: true })
  });
  assert.equal(wrongRoom.status, 409);
  assert.equal((await wrongRoom.json()).code, "target_active");

  const wrongTok = await fetch(`${portal.url}/api/v1/actions/worker.ack_reminder`, {
    method: "POST",
    headers,
    body: JSON.stringify({ request_id: "try-wrong", args: { room_id: roomId, worker_id: workerId, token: "wrongtok" }, confirmed: true })
  });
  assert.equal(wrongTok.status, 409);
  assert.equal((await wrongTok.json()).code, "held_delivery_changed");
  assert.equal(fs.existsSync(path.join(scratch, "steered.txt")), false);
  console.log("PASS guards: cross-origin, unconfirmed, wrong-room, and wrong-token requests were refused");

  if (process.env.PORTAL_HELD_DELIVERY_BROWSER === "1") {
    await browserCheck(portal, workerId, token, expectedCommand);
  } else {
    const ok = await fetch(`${portal.url}/api/v1/actions/worker.ack_reminder`, {
      method: "POST",
      headers,
      body: JSON.stringify({ request_id: "try-confirm", args: { room_id: roomId, worker_id: workerId, token }, confirmed: true })
    });
    assert.equal(ok.status, 200, await ok.clone().text());
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.result.room_id, roomId);
    assert.equal(body.result.worker_id, workerId);
    assert.equal(body.result.token, token);
    assert.ok(body.result.status === "accepted" || body.result.status === "queued");
  }

  await until("worker to receive exact steer text", () =>
    fs.existsSync(path.join(scratch, "steered.txt")) &&
    fs.readFileSync(path.join(scratch, "steered.txt"), "utf8").trim() === `Run: tt ack ${token}`);
  await until("held follow-up message to be released after ack", () =>
    fs.existsSync(path.join(scratch, "released.txt")));
  await until("held_delivery need to clear from snapshot", async () => {
    const snap = await getJson("/api/v1/snapshot");
    return !snap.needs.some(entry => entry.kind === "held_delivery" && entry.subject_id === workerId);
  });
  // Verify the room's worker_steered receipt did not publish the ack token.
  const reader = new TalkingStickService({ dataDir });
  try {
    const steeredEvents = reader.getRecentRoomEvents({ room_id: roomId, limit: 10, event_types: ["worker_steered"] });
    assert.ok(steeredEvents.length >= 1, "expected a worker_steered room receipt");
    for (const ev of steeredEvents) {
      assert.equal(String(ev.payload?.body ?? "").includes(token), false, "room receipt must not contain the ack token");
    }
  } finally {
    reader.close();
  }
  console.log(`PASS steer + clear: worker received "Run: tt ack ${token}", acked, received held follow-up, need cleared, and token omitted from room receipt`);

  // Repeat after clear must refuse with held_delivery_cleared.
  const repeat = await fetch(`${portal.url}/api/v1/actions/worker.ack_reminder`, {
    method: "POST",
    headers,
    body: JSON.stringify({ request_id: "try-after-clear", args: { room_id: roomId, worker_id: workerId, token }, confirmed: true })
  });
  assert.equal(repeat.status, 409);
  assert.equal((await repeat.json()).code, "held_delivery_cleared");
  console.log("PASS stale-after-clear: repeat request refused with held_delivery_cleared");

  daemon.kill("SIGTERM");
  await daemonExit;
} finally {
  if (portal) await portal.close().catch(() => {});
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    daemon.kill("SIGKILL");
  }
}

async function browserCheck(portalHandle, expectedWorker, expectedToken, expectedCommand) {
  const browser = process.env.ROOMS_TRY_BROWSER || "agent-browser";
  const config = path.join(scratch, "browser.json");
  fs.writeFileSync(config, "{}", { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_BROWSER_")));
  const sockets = path.join(scratch, "b");
  fs.mkdirSync(sockets, { mode: 0o700 });
  env.AGENT_BROWSER_SOCKET_DIR = sockets;
  const { agentBrowserScratchArgs } = await import("./chrome-launch.mjs");
  const flags = ["--config", config, "--namespace", "held", "--session", "p", "--headed", "false",
    ...agentBrowserScratchArgs(scratch)];
  if (process.env.ROOMS_TRY_CHROME) flags.push("--executable-path", process.env.ROOMS_TRY_CHROME);
  const ab = async (...args) => (await runFile(browser, [...flags, ...args], { env, timeout: 25_000 })).stdout.trim();
  const evalPage = async expr => JSON.parse(await ab("eval", expr));
  const waitPage = async (what, expr, ms = 20_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      try {
        const value = await evalPage(expr);
        if (value) return value;
      } catch { /* loading */ }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await pause(150);
    }
  };
  try {
    await ab("open", pathToFileURL(portalHandle.launchFilePath).href);
    for (const [w, h] of [[1280, 800], [800, 800]]) {
      await ab("set", "viewport", String(w), String(h));
      await evalPage("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
      const chipMetrics = await waitPage(`unbroken code chip at ${w}x${h}`, `(() => {
        const chip = document.querySelector(".need-cmd");
        if (!chip) return null;
        const range = document.createRange();
        range.selectNodeContents(chip);
        const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        const style = getComputedStyle(chip);
        return { text: chip.textContent, lineCount: rects.length, whiteSpace: style.whiteSpace };
      })()`);
      assert.equal(chipMetrics.text, expectedCommand);
      assert.equal(chipMetrics.whiteSpace, "nowrap");
      assert.equal(chipMetrics.lineCount, 1, `held-delivery command wrapped into ${chipMetrics.lineCount} lines at ${w}x${h}`);
      console.log(`PASS browser ${w}x${h}: .need-cmd rendered unbroken on 1 line (${chipMetrics.whiteSpace})`);
    }
    await ab("set", "viewport", "1280", "800");
    await evalPage("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");

    // First click opens inline confirmation naming worker & token; Cancel leaves state untouched.
    await ab("click", `[data-key="need-action:held_delivery:${expectedWorker}:worker.ack_reminder"]`);
    const confirmText = await waitPage("inline confirmation", `document.querySelector(".need-confirm-text")?.textContent ?? null`);
    assert.ok(confirmText.includes(expectedWorker), `confirm must name worker: ${confirmText}`);
    assert.ok(confirmText.includes(expectedToken), `confirm must name token: ${confirmText}`);
    assert.equal(fs.existsSync(path.join(scratch, "steered.txt")), false);

    await ab("click", `[data-key="need-cancel:held_delivery:${expectedWorker}"]`);
    await waitPage("confirmation dismissed", `!document.querySelector(".need-confirm")`);
    assert.equal(fs.existsSync(path.join(scratch, "steered.txt")), false);
    console.log(`PASS browser: inline confirmation named ${expectedWorker} and ${expectedToken}; Cancel sent nothing`);

    // Click again and Confirm -> steers worker and clears need live without reload.
    await ab("click", `[data-key="need-action:held_delivery:${expectedWorker}:worker.ack_reminder"]`);
    await waitPage("inline confirmation reopened", `Boolean(document.querySelector(".need-confirm"))`);
    await ab("click", `[data-key="need-confirm:held_delivery:${expectedWorker}"]`);
    await waitPage("held_delivery need to disappear live", `!document.querySelector(".need.is-held-delivery")`);
    console.log("PASS browser: confirmed one-click action steered worker and cleared the held-delivery need live");
  } finally {
    try { await ab("close"); } catch { /* already closed */ }
  }
}
