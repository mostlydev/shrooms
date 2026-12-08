#!/usr/bin/env bash
set -euo pipefail
: "${TRY_WORK:?Run with scripts/try-pr.}"
: "${TRY_ROOM:?Run with scripts/try-pr.}"
: "${TRY_CLONE:?Run with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "This scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "This scenario needs the isolated paths from scripts/try-pr." >&2; exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"

cat <<'TEXT'
The fixture requests moving keeper fixture-manager from codex:earlier to codex:restarted.
In the real prompt, check the earlier and new sessions, the new PID, and the mock room path.
Approve to see “Keeper fixture-manager moved to codex:restarted” and the new agent ID in /keeper.
Decline to see the earlier agent ID remain. Cold automated runs inject approval without a browser.
Fail if any live room appears or the designation changes before approval.
TEXT

export TT_DISABLE_KEEPER_PROMPTS=1
node --input-type=module - <<'JS'
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { getCurrentProcessStartedAt } = await import(dist + "process-utils.js");
const { fulfillKeeperApproval } = await import(dist + "cli/keeper-approval.js");
const { hostname } = await import("node:os");
const browserDecision = process.env.ROOMS_TRY_KEEPER_HEADLESS;
if (browserDecision && (!["approve", "decline"].includes(browserDecision) ||
    process.env.ROOMS_TRY_KEEPER_PROMPT === "1")) {
  throw new Error("Use ROOMS_TRY_KEEPER_HEADLESS=approve or decline without the desktop prompt flag.");
}
const { promptKeeperInBrowser } = await import(dist + "keeper-approval.js");
const { execFile } = await import("node:child_process");
const { writeFileSync } = await import("node:fs");
const { basename } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const { promisify } = await import("node:util");
const { agentBrowserScratchArgs, openScratchChrome } = await import(pathToFileURL(process.env.TRY_CLONE + "/scripts/try/chrome-launch.mjs").href);
const openIsolated = (url, signal) => openScratchChrome(process.env.TRY_WORK, url, signal);

async function runHeadlessBrowser(request) {
  const config = process.env.TRY_WORK + "/headless-browser.json";
  writeFileSync(config, "{}");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_BROWSER_")));
  const executable = process.env.ROOMS_TRY_CHROME ??
    (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "");
  const flags = ["--config", config, "--namespace", basename(process.env.TRY_WORK), "--session", "approval",
    "--headed", "false", ...agentBrowserScratchArgs(process.env.TRY_WORK),
    ...(executable ? ["--executable-path", executable] : [])];
  const run = async (...args) => (await promisify(execFile)("agent-browser", [...flags, ...args], { env, timeout: 30_000 })).stdout.trim();
  const label = browserDecision === "approve" ? "Approve" : "Decline";
  const expected = browserDecision === "approve" ? "approved" : "declined";
  let interaction;
  try {
    const outcome = await promptKeeperInBrowser(request, async url => {
      interaction = (async () => {
        await run("open", url);
        await run("wait", "--text", "Move a keeper designation");
        await run("wait", "--text", "Replacing codex:earlier");
        await run("find", "role", "button", "click", "--name", label);
        const response = browserDecision === "approve"
          ? "You approved this request. Check the rooms command for the result."
          : "Declined. You can close this page.";
        await run("wait", "--text", response);
        console.log(`Headless Chrome clicked ${label}. Page response: ${response}`);
      })();
      await interaction;
    });
    await interaction;
    if (outcome !== expected) throw new Error(`Expected browser decision ${expected}.`);
    return outcome;
  } finally {
    if (interaction) await run("close");
  }
}

const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  const startedAt = getCurrentProcessStartedAt();
  const caller = (id) => ({ alias: "fixture-manager", agent_id: `codex:${id}`, endpoint: {
    transport: "codex_queue", address: id, host_id: hostname(), harness_session_id: `harness:${id}`,
    pid: process.pid, process_started_at: startedAt, secret: null
  } });
  const earlier = caller("earlier");
  const restarted = caller("restarted");
  const room = service.joinPath({ context_path: process.env.TRY_ROOM, agent_id: "human:fixture-member" });
  service.registerKeeper(earlier);
  service.setRoomKeeper({ room_id: room.room_id, agent_id: "human:fixture-operator", alias: earlier.alias });
  const pending = service.prepareKeeperTakeover(restarted);
  const fallback = `Set fixture-manager from the operator shell after registering the new inbox.`;
  const realPrompt = process.env.ROOMS_TRY_KEEPER_PROMPT === "1";
  const observeOnly = realPrompt && process.env.ROOMS_TRY_KEEPER_OBSERVE === "1";
  if (realPrompt) delete process.env.TT_DISABLE_KEEPER_PROMPTS;
  if (observeOnly) {
    console.log("Observing the browser launch only. The test page has no approval buttons.");
    let opened = false;
    let fetchedByBrowser = false;
    const outcome = await promptKeeperInBrowser(pending.request, openIsolated, {
      observeOnly: true,
      timeoutMs: 15_000,
      onOpened: () => { opened = true; console.log("Isolated Chrome accepted the approval page."); },
      onPageFetched: userAgent => {
        fetchedByBrowser = userAgent?.startsWith("Mozilla/") === true;
        if (fetchedByBrowser) console.log("The browser fetched the loopback approval page.");
      }
    });
    if (!opened || !fetchedByBrowser) {
      throw new Error(typeof outcome === "string" ? `Browser observation incomplete (${outcome}).` : outcome.reason);
    }
    if (service.getRoomKeeper(room.room_id)?.agent_id !== earlier.agent_id) {
      throw new Error("The observation changed the designation.");
    }
    console.log("Observation complete. The earlier designation is still in place.");
  } else {
    const prompt = browserDecision ? runHeadlessBrowser : realPrompt
      ? (request) => promptKeeperInBrowser(request, openIsolated)
      : async () => "approved";
    const result = await fulfillKeeperApproval(pending, fallback, prompt);
    const expected = result.keeper_approval === "approved" ? restarted.agent_id : earlier.agent_id;
    if (service.getRoomKeeper(room.room_id)?.agent_id !== expected) throw new Error("Approval did not preserve the expected designation.");
    if (browserDecision && result.keeper_approval !== (browserDecision === "approve" ? "approved" : "declined")) {
      console.error(result.keeper_message);
      process.exitCode = 1;
    } else if (realPrompt && result.keeper_approval !== "approved" && result.keeper_approval !== "declined") {
      console.error(result.keeper_message);
      process.exitCode = 1;
    } else {
      console.log(result.keeper_message);
      if (browserDecision) console.log(`Scratch designation: ${expected}.`);
    }
  }
} finally {
  service.close();
}
JS
