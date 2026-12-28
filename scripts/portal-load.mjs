// Run with node --import tsx scripts/portal-load.mjs. Requires Playwright and Chrome.
import { now, loopDelay } from "./portal-load-clock.mjs";
import { fork, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const seconds = Number(process.argv.find(arg => arg.startsWith("--seconds="))?.split("=")[1] ?? 0);
if (!Number.isInteger(seconds) || seconds < 0 || seconds > 600) throw Error("Expected 0–600 seconds");
const slow = process.argv.slice(3).filter(arg => arg === "--slow" || arg.startsWith("--slow="));
if (slow.length > 1 || (slow.length && !/^--slow=([1-9]|[1-9][0-9]|100)$/.test(slow[0])))
  throw Error("Expected --slow=N with an integer from 1 to 100");
const cpuRate = slow.length ? Number(slow[0].slice(7)) : 1;
const paired = seconds > 0 || slow.length > 0 || process.argv.includes("--paired");

// Only probe outside the workload. Never request a display wake.
function displayState() {
  if (process.platform !== "darwin") return "unknown";
  const probe = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e",
    'ObjC.import("CoreGraphics"); var id=$.CGMainDisplayID(); id ? ($.CGDisplayIsAsleep(id) ? "asleep" : "awake") : "unknown"'],
    { encoding: "utf8", timeout: 2000 });
  const value = probe.stdout?.trim();
  return probe.status === 0 && ["awake", "asleep"].includes(value) ? value : "unknown";
}
function sample(kind, fields) {
  if (paired || kind === "browser" || kind === "display") console.log(JSON.stringify({ kind, theme, cpuRate, at: Date.now(), load: os.loadavg()[0], ...fields }));
}
const theme = process.argv[2] || "orrery";
if (!["orrery", "lens"].includes(theme)) throw Error("Expected orrery or lens");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "portal-load-")));
const dataDir = path.join(root, "data");
const home = path.join(root, "home");
fs.mkdirSync(home);
const chrome = process.env.CHROME_PATH;
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
const env = {
  PATH: process.env.PATH,
  HOME: home,
  TALKING_STICK_DATA_DIR: dataDir,
  TT_SERVER_STATE_DIR: path.join(root, "server"),
  TALKING_STICK_DISABLE_SKILL_SYNC: "1",
  TALKING_STICK_DISABLE_SKILLER: "1",
};
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
const { TalkingStickService } = await import("../src/service.ts");
const { ServerStore } = await import("../src/server/state.ts");
const { prepareServerRoot } = await import("../src/server/root.ts");
const { Server, acquireOwnerLock, SERVER_CONTROL_CAPABILITIES } = await import("../src/server/daemon.ts");
const { serverPaths } = await import("../src/server/run.ts");
const { getCurrentProcessStartedAt } = await import("../src/process-utils.ts");
const { createSystemNativeWakeTransport, TalkingStickCommands } = await import("../src/index.ts");
const { startIntakeServer } = await import("../src/server/intake.ts");
const { createRoomBridge } = await import("../src/server/room-bridge.ts");
const hostId = os.hostname();
const service = new TalkingStickService({ dataDir, hostId, processLivenessChecker: () => "alive",
  nativeWakeTransport: createSystemNativeWakeTransport({ timeout_ms: 5000 }) });
const srv = prepareServerRoot(dataDir);
const paths = serverPaths(srv.dir);
const store = new ServerStore(path.join(srv.dir, "server.sqlite"));
const started = getCurrentProcessStartedAt();
// This private lock advertises capability support only inside the scratch profile.
const release = acquireOwnerLock(
  paths.lock,
  {
    pid: process.pid,
    process_started_at: started,
    socket_path: paths.legacySocket,
    capabilities: [
      ...SERVER_CONTROL_CAPABILITIES,
      "worker_model",
      "worker_model_claude",
      "model_plans",
      "model_catalog_v1",
    ],
  },
  () => "alive",
);
const at = new Date().toISOString();
const { FakeAdapter } = await import("../tests/fixtures/server-fake.ts");
const attempts = [];
const adapters = { claude: new FakeAdapter(), codex: new FakeAdapter("codex") };
const socketPath = path.join(root, "i.sock");
const daemon = new Server({ store, dataDir, adapters, processLiveness: () => "alive", log: console.warn,
  ...(seconds ? { socketPath, bridge: createRoomBridge(service, { dataDir, hostId }) } : {}) });
daemon.reconcileStartup();
let portal, browser, storm, listener, traffic, sender;
let stopTraffic = false;
try {
  let intake;
  const daemonDelay = seconds && loopDelay();
  const depth = () => store.db.prepare("SELECT count(*) n FROM inputs WHERE state='journalled'").get().n;
  if (seconds) listener = await startIntakeServer(socketPath, async message => {
    const entered = now();
    const result = await daemon.acceptIntake(message);
    if (message.type === "deliver") intake = { entered, handler: now() - entered, depth: depth() };
    return result;
  });
  const rooms = Array.from({ length: 20 }, (_, i) => {
    const cwd = path.join(root, "project-" + String(i).padStart(2, "0"));
    fs.mkdirSync(cwd);
    const room = service.openRoom({ context_path: cwd });
    return { cwd, id: room.room_id };
  });
  for (let i = 0; i < 70; i++) {
    const id = "worker-" + String(i).padStart(2, "0");
    const harness = i < 50 ? "claude" : "codex";
    const { cwd } = rooms[i % 20];
    const session = "fixture-" + i;
    store.addWorker(
      {
        worker_id: id,
        harness,
        cwd,
        permissions:
          harness === "claude"
            ? { harness, mode: "default" }
            : { harness, sandbox: "read-only", approval: "never" },
        env: [],
      },
      "human:operator",
      at,
    );
    await daemon.tick();
    const handle = adapters[harness].last;
    handle.emit({ type: "session", session_id: session });
    handle.setModel = async ({ model }) => {
      attempts.push(id);
      return i === 1 ? { status: "rejected", error: "fixture refusal" } : { status: "applied", model };
    };
    if (i === 0) handle.emit({ type: "turn_started", native_turn_id: "busy" });
    store.updateGeneration(id, 1, { thread_model: "m1", thread_model_source: "observed" });
    store.updateWorkerModelCatalog(id, {
      refresh_status: theme === "lens" && i === 2 ? "stale" : "fresh",
      models: [
        { id: "m1", label: "First", applies_live: true },
        { id: "m2", label: "Second", applies_live: true },
      ],
      default_model: "m1",
      capabilities: { timing: "when_idle", refresh_mode: "live", effort: "unsupported", reset: "native" },
      fetched_at: at,
    });
    const process_metadata = {
      host_id: os.hostname(),
      pid: process.pid,
      process_started_at: started,
      harness_host_id: os.hostname(),
      harness_pid: handle.pid,
      harness_process_started_at: handle.processStartedAt,
      session_kind: "harness_cli",
      display_name: id,
      harness_name: harness,
      harness_session_id: "harness:" + session,
    };
    const agent_id = harness + ":" + id;
    const { room_id } = service.joinPath({ agent_id, context_path: cwd, process_metadata });
    if (seconds && i === 69) {
      new TalkingStickCommands(service).registerNativeWakeEndpoints({ agent_id, process_metadata },
        { room_id, env: handle.spec.server_env, host_id: hostId });
    }
  }
  // The room store, snapshot projection, HTTP actions, SSE and daemon are real.
  // The fake adapters supply catalogs, model outcomes and liveness without
  // spawning or querying any provider.
  portal = fork(new URL("./portal-load-child.mjs", import.meta.url), [dataDir, theme], { env });
  const launchFile = await new Promise((resolve, reject) => {
    portal.once("message", resolve);
    portal.once("error", reject);
    portal.once("exit", code => reject(Error("Portal exited " + code)));
  });
  browser = await chromium.launch({
    ...(chrome ? { executablePath: chrome } : { channel: "chrome" }),
    env,
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1550, height: 970 } });
  sample("browser", { version: browser.version(), executable: chrome ? path.basename(chrome) : "chrome",
    display: displayState() });
  const control = paired ? await browser.newPage() : null;
  if (control) {
    if (slow.length) {
      for (const target of [page, control]) {
        const session = await target.context().newCDPSession(target);
        await session.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
      }
    }
    const frames = await control.evaluate(() => new Promise(resolve => {
      const times = [];
      const deadline = setTimeout(() => resolve(null), 5000);
      function frame(t) {
        times.push(t);
        if (times.length < 22) return requestAnimationFrame(frame);
        clearTimeout(deadline);
        resolve(times.slice(2).map((time, i) => time - times[i + 1]).sort((a, b) => a - b));
      }
      requestAnimationFrame(frame);
    }));
    sample("blankFrames", { count: frames?.length ?? 0, p50: frames?.[9] ?? null, max: frames?.at(-1) ?? null });
    await control.setContent(`<button onclick="document.querySelector('output').textContent='Ready'">Change</button>
      <select id="pick" oninput="document.querySelector('output').textContent='Ready'"><option>One</option><option>Two</option></select><output></output>`);
  }
  page.setDefaultTimeout(25000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 100)));
  let submits = 0;
  let admitted = false;
  let refreshes = 0;
  let dropped = 0;
  await page.route("**/api/v1/actions/models.*", async (route) => {
    const action = route.request().url().split(".").pop();
    if (["batch_apply", "apply"].includes(action)) submits++;
    if (action === "refresh") refreshes++;
    try {
      const started = performance.now();
      const res = await route.fetch({ timeout: 60000 });
      sample("http", { action, status: res.status(), ms: Math.ceil(performance.now() - started) });
      console.log(action, res.status());
      if (action === "batch_apply") admitted = res.status() === 200;
      await new Promise((r) => setTimeout(r, 650));
      if (action === "batch_apply") {
        await route.abort("failed");
        dropped++;
      } else await route.fulfill({ response: res });
    } catch {
      errors.push("request failed: " + action);
      await route.abort().catch(() => {});
    }
  });
  const records = [];
  const check = (label, value) => {
    console.log(label, value);
    if (!value) errors.push(label);
  };
  // Keep one real intake route busy alongside the browser. Never infer receipt
  // from the socket response or completion from the receipt.
  async function requests() {
    const worker = adapters.codex.last;
    sender = fork(new URL("./portal-load-sender.mjs", import.meta.url),
      [dataDir, socketPath, rooms[9].id], { env });
    const next = () => new Promise((resolve, reject) => {
      const exited = () => reject(Error("Sender exited before responding"));
      sender.once("exit", exited);
      sender.once("message", message => {
        sender.off("exit", exited);
        resolve(message);
      });
    });
    if (!(await next()).ready) throw Error("sender startup failed");
    let n = 0;
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    let due = now();
    daemonDelay();
    do {
      const body = "sample-" + (++n) + "-end";
      intake = undefined;
      const response = next();
      const issued = now();
      sender.send({ n, body, due });
      const asked = await response;
      const resumed = now();
      const { scheduled, start, connectAt, writeAt, answerAt, returnAt, sentAt, senderLag } = asked;
      if (!intake || n !== asked.n || !(start <= connectAt && connectAt <= writeAt &&
        writeAt <= intake.entered && intake.entered <= answerAt && answerAt <= returnAt))
        throw Error("missing or unordered socket timestamps");
      while (worker.submitted.length < n && now() - start < 5000) await pause(10);
      const input = worker.submitted[n - 1];
      if (!input?.text.includes(body) || worker.submitted.length !== n) throw Error("missing or duplicate prompt " + n);
      const native_turn_id = "sample-" + n;
      worker.emit({ type: "turn_started", native_turn_id, input_id: input.input_id });
      const status = () => service.getRequestReplies({ request_id: asked.request_id }).recipient_status[0];
      if (status().received_at) throw Error("premature receipt");
      service.acknowledgeNativeDelivery({ agent_id: "codex:worker-69", token: /tt ack (\S+)/.exec(input.text)[1],
        harness_session_id: "harness:fixture-69", host_id: hostId });
      const ackAt = now();
      if (!status().received_at || status().replied) throw Error("receipt and answer conflated");
      worker.emit({ type: "turn_completed", native_turn_id, outcome: "success" });
      if (store.input(input.input_id).state !== "completed") throw Error("missing completion");
      sample("intake", {
        n, due, issued, scheduled, start, connectAt, writeAt, intakeAt: intake.entered, answerAt, returnAt, sentAt, resumed, ackAt,
        issueDelay: Math.max(0, start - due), senderLag, daemonLag: daemonDelay(),
        toSender: scheduled - issued, toWrite: writeAt - start, wireWait: intake.entered - writeAt,
        beforeIntake: intake.entered - start, handler: intake.handler, roundtrip: returnAt - start,
        retry: sentAt - returnAt, toDaemon: resumed - sentAt, receipt: ackAt - start,
        rss: process.memoryUsage().rss, atIntake: intake.depth, queued: depth(),
      });
      due = now() + 250;
    } while (!stopTraffic);
    if (!n || worker.submitted.length !== n || depth() !== 0) throw Error("intake did not drain");
  }
  if (seconds) traffic = requests().catch(error => { console.error(error); errors.push("intake: " + error.message); });
  const key = (k) => page.locator('[data-key="' + k + '"]');
  const group = key("settings:cell:claude:group:model");
  const apply = key("settings:apply");
  async function selectOnFrame(control, value) {
    await control.evaluate((node, value) => {
      if (node.disabled || !Array.from(node.options).some((o) => o.value === value && !o.disabled))
        throw Error("Selection unavailable");
      window.selectDue = performance.now() + 32;
      setTimeout(() => {
        const current = document.querySelector(
          node.id ? "#" + node.id : '[data-focus-id="' + node.dataset.focusId + '"]',
        );
        if (!current || current.disabled) return;
        current.value = value;
        current.dispatchEvent(new Event("input", { bubbles: true }));
        current.dispatchEvent(new Event("change", { bubbles: true }));
      }, 32);
    }, value);
  }
  async function measure(page, trigger, selector, pattern) {
    await page.evaluate(
      ({ selector, pattern }) => {
        const match = new RegExp(pattern, "i");
        const visible = () =>
          Array.from(document.querySelectorAll(selector)).some((node) => {
            const r = node.getBoundingClientRect();
            return (
              node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
              r.width &&
              r.height &&
              r.top < innerHeight &&
              r.bottom > 0 &&
              r.left < innerWidth &&
              r.right > 0 &&
              match.test(node.innerText)
            );
          });
        if (visible()) throw Error("Status already visible before input " + pattern);
        window.sample = null;
        // Trusted input carries a browser timestamp from before its handlers.
        // Synthetic select changes use a deadline in the renderer. Timing
        // from a Node-side command would include the server's SQLite work.
        window.selectDue = null;
        const observe = (e) => {
          for (const type of ["pointerdown", "keydown", "input"])
            window.removeEventListener(type, observe, true);
          const start = e.isTrusted ? e.timeStamp : (window.selectDue ?? e.timeStamp);
          window.inputDelay = performance.now() - start;
          function read() {
            const seen = visible();
            // The next frame includes a paint opportunity for the frame we observed.
            if (seen)
              requestAnimationFrame(() => {
                window.sample = performance.now() - start;
              });
            else if (performance.now() - start < 3000) requestAnimationFrame(read);
            else window.sample = -1;
          }
          requestAnimationFrame(read);
        };
        for (const type of ["pointerdown", "keydown", "input"]) window.addEventListener(type, observe, true);
      },
      { selector, pattern },
    );
    await trigger();
    await page.waitForFunction(() => window.sample !== null, undefined, { timeout: 8000 });
    return page.evaluate(() => ({ ms: Math.ceil(window.sample), inputDelay: Math.ceil(window.inputDelay) }));
  }
  async function time(label, trigger, selector, pattern) {
    const result = await measure(page, trigger, selector, pattern);
    const { ms } = result;
    sample("paint", { label, ...result, rss: process.memoryUsage().rss });
    if (control) {
      await control.evaluate(() => { document.querySelector("output").textContent = ""; });
      const button = control.locator("button");
      const baseline = await measure(control, () => {
        if (label.startsWith("room-") || label === "stage") return selectOnFrame(control.locator("select"), "Two");
        if (label === "edit") return button.press("Enter");
        return label === "apply" ? button.dblclick() : button.click();
      }, "output", "Ready");
      sample("control", { label, ...baseline });
      check("control responded", baseline.ms >= 0);
    }
    records.push({ label, ms });
    console.log(label, ms);
  }
  const open = async () => {
    if (!(await group.isVisible()))
      await time("open", () => page.locator("#settings-gear").click(), ".settings-group-btn", "Claude");
  };
  const select = async () => {
    await time("choices", () => group.click(), "#settings-popover .role-pick", "Second");
    const choice = key("settings-pop:model:m2");
    await choice.focus();
    await time("edit", () => choice.press("Enter"), '[data-key="settings:cell:claude:group:model"]', "Second");
    await page.locator('[data-key="settings:apply"]:enabled').waitFor();
  };
  await page.goto(pathToFileURL(launchFile).href);
  console.log(browser.version());
  if (theme === "lens") {
    const openLens = async () => {
      await page.waitForFunction(() => window.lensConnection?.state.rooms.size === 20);
      if (!(await page.locator(".model-panel").isVisible())) {
        await time("models", () => page.locator("#models").click(), ".model-panel .model-note", "70 session");
      }
    };
    await openLens();
    const select = page.locator('.model-panel select[data-focus-id^="model|select|"]').first();
    await select.scrollIntoViewIfNeeded();
    await time(
      "stage",
      () => selectOnFrame(select, "m2"),
      ".model-row .model-note",
      "Preview|Check|Wait|Queued",
    );
    await page.locator('.model-panel button[data-focus-id^="model|apply|"]:enabled').first().waitFor();
    await page.reload();
    await openLens();
    check("Lens staged model after reload", (await select.inputValue()) === "m2");
    const refresh = page.locator('.model-panel button[data-focus-id^="model|refresh-catalog|"]').first();
    await refresh.scrollIntoViewIfNeeded();
    await time(
      "catalog",
      () => refresh.click(),
      '.model-panel button[data-focus-id^="model|refresh-catalog|"]',
      "Refreshing",
    );
    await page.waitForTimeout(1200);
    check(
      "one catalog refresh",
      refreshes === 1 && JSON.parse(store.worker("worker-02").model_catalog_json).refresh_status === "pending",
    );
    check("Lens no automatic write", submits === 0 && attempts.length === 0);
  } else {
    const visit = async (n) => {
      // Page navigation and waiting for the initial snapshot precede user input.
      const finder = page.locator("#room-find");
      await finder.waitFor();
      await finder.locator('option[value="' + rooms[n].id + '"]').waitFor({ state: "attached" });
      await time(
        "room-" + n,
        () => selectOnFrame(finder, rooms[n].id),
        "#sheet-title",
        "project-" + String(n).padStart(2, "0"),
      );
    };
    const draft = page.locator("#compose-body");
    await visit(0);
    await draft.fill("draft for zero");
    await visit(1);
    check("draft isolated", (await draft.inputValue()) === "");
    await visit(0);
    check("draft after switch", (await draft.inputValue()) === "draft for zero");
    await open();
    await select();
    await page.reload();
    await visit(0);
    check("draft after reload", (await draft.inputValue()) === "draft for zero");
    await open();
    const retained = (await group.innerText()).includes("Second");
    check("draft retained", retained);
    if (!retained) await select();
    await page.locator('[data-key="settings:apply"]:enabled').waitFor();
    let count = 0;
    const rect = await apply.boundingBox();
    const until = performance.now() + seconds * 1000;
    storm = setInterval(() => {
      if (count >= 120 && performance.now() >= until) {
        clearInterval(storm);
        return;
      }
      for (let i = 0; i < 4; i++) {
        const n = count++ % 20;
        if (seconds && n === 9) continue;
        service.sendMessage({
          room_id: rooms[n].id,
          agent_id: "claude:worker-" + String(n).padStart(2, "0"),
          body: "traffic " + count,
        });
      }
    }, 200);
    await time(
      "apply",
      () => page.mouse.dblclick(rect.x + rect.width / 2, rect.y + rect.height / 2),
      "#settings-grid span,.settings-apply-btn,[data-action-state]",
      "Submitting|Applying|Accepted|Queued|Verifying",
    );
    await page.setViewportSize({ width: 1310, height: 875 });
    console.log("apply status", (await page.locator("#settings-grid").innerText()).slice(0, 145));
    await key("settings:close").press("Enter");
    await visit(2);
    await draft.fill("another draft");
    await visit(3);
    await visit(2);
    check("draft under load", (await draft.inputValue()) === "another draft");
    for (let i = 0; i < 150 && !dropped; i++) await page.waitForTimeout(100);
    check("admitted after dropped receipt", admitted && dropped === 1);
    await page.context().setOffline(true);
    await page.waitForTimeout(350);
    await page.context().setOffline(false);
    let nextRoom = 4;
    while (performance.now() < until) {
      await visit(nextRoom++ % 20);
      await page.waitForTimeout(500);
    }
    clearInterval(storm);
    await page.reload();
    await open();
    console.log("events", count);
    check("concurrent traffic", count > 0);
    const status = page.locator("#settings-grid");
    const inProgress = await status.innerText();
    check(
      "queued batch visible after reload",
      /queued|pending|waiting|applying|running|accepted/i.test(inProgress),
    );
    const states = () =>
      store.db.prepare("SELECT status,count(*) n FROM settings_batch_items GROUP BY status").all();
    console.log(states());
    async function ticks(count) {
      const start = now();
      const durations = [];
      for (let i = 0; i < count; i++) {
        const before = now();
        await daemon.tick();
        durations.push(now() - before);
        if (process.argv.includes("--yield-ticks")) await new Promise(resolve => setImmediate(resolve));
      }
      sample("ticks", { start, end: now(), durations });
    }
    await ticks(20);
    console.log("before idle", states(), attempts.length);
    check(
      "busy deferred",
      !attempts.includes("worker-00") && states().find((s) => s.status === "queued")?.n === 1,
    );
    adapters.claude.handles[0].emit({ type: "turn_completed", native_turn_id: "busy", outcome: "success" });
    await ticks(4);
    portal.send("sync");
    await page.waitForTimeout(2000);
    console.log("terminal", states(), attempts.length);
    const summary = await page.locator("#settings-grid").innerText();
    console.log(summary.slice(0, 180));
    check("visible outcomes", /49 (applied|verified)/i.test(summary) && /1 (need|failed)/i.test(summary));
    check(
      "effective model",
      Array.from(
        { length: 70 },
        (_, i) =>
          store.latestGeneration("worker-" + String(i).padStart(2, "0")).thread_model ===
          (i >= 50 || i === 1 ? "m1" : "m2"),
      ).every(Boolean),
    );
    check(
      "one batch",
      submits === 1 && store.db.prepare("SELECT COUNT(*) n FROM settings_batches").get().n === 1,
    );
    check("one dispatch each", attempts.length === 50 && new Set(attempts).size === 50);
    check("49 applied", states().find((s) => s.status === "applied")?.n === 49);
    check("one failed", states().find((s) => s.status === "failed")?.n === 1);
  }
  stopTraffic = true;
  await traffic;
  const ms = records
    .map((r) => r.ms)
    .filter((n) => n >= 0)
    .sort((a, b) => a - b);
  const percentile = (p) => ms[Math.ceil(p * ms.length) - 1];
  console.log({
    inputs: records.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: ms.at(-1),
    over250: ms.filter((n) => n > 250).length,
    missing: records.length - ms.length,
  });
  check(
    "feedback",
    records.every((r) => r.ms >= 0 && r.ms <= 250),
  );
  if (errors.length) throw Error(errors.join(", "));
} finally {
  clearInterval(storm);
  stopTraffic = true;
  await traffic;
  if (sender?.connected) {
    await new Promise(resolve => {
      sender.once("exit", resolve);
      sender.disconnect();
    });
  }
  await listener?.close();
  if (browser) sample("display", { phase: "end", display: displayState() });
  await browser?.close();
  if (portal?.connected) {
    await new Promise(resolve => {
      portal.once("exit", resolve);
      portal.disconnect();
    });
  }
  release();
  store.close();
  service.close();
  fs.rmSync(root, { recursive: true, force: true });
}
