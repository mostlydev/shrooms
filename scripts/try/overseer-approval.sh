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
   [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; then
  echo "This scenario needs the isolated paths from scripts/try-pr." >&2; exit 1
fi

cat <<'TEXT'
The fixture requests moving overseer fixture-manager from codex:earlier to codex:restarted.
In the real prompt, check the earlier and new sessions, the new PID, and the mock room path.
Approve to see “Overseer fixture-manager moved to codex:restarted” and the new agent ID in /overseer.
Decline to see the earlier agent ID remain. Cold automated runs inject approval without a browser.
Fail if any live room appears or the designation changes before approval.
TEXT

export TT_DISABLE_OVERSEER_PROMPTS=1
node --input-type=module - <<'JS'
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { getCurrentProcessStartedAt } = await import(dist + "process-utils.js");
const { requestOverseerApproval } = await import(dist + "overseer-approval.js");
const { fulfillOverseerApproval } = await import(dist + "cli/overseer-approval.js");
const { hostname } = await import("node:os");
const browserDecision = process.env.ROOMS_TRY_OVERSEER_HEADLESS;
if (browserDecision && (!["approve", "decline"].includes(browserDecision) ||
    process.env.ROOMS_TRY_OVERSEER_PROMPT === "1")) {
  throw new Error("Use ROOMS_TRY_OVERSEER_HEADLESS=approve or decline without the desktop prompt flag.");
}
const { promptOverseerInBrowser } = await import(dist + "overseer-approval.js");
const { execFile } = await import("node:child_process");
const { writeFileSync } = await import("node:fs");
const { basename } = await import("node:path");
const { promisify } = await import("node:util");

async function runHeadlessBrowser(request) {
  const config = process.env.TRY_WORK + "/headless-browser.json";
  writeFileSync(config, "{}");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_BROWSER_")));
  const executable = process.env.ROOMS_TRY_CHROME ??
    (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "");
  const flags = ["--config", config, "--namespace", basename(process.env.TRY_WORK), "--session", "approval",
    "--headed", "false", ...(executable ? ["--executable-path", executable] : [])];
  const run = async (...args) => (await promisify(execFile)("agent-browser", [...flags, ...args], { env, timeout: 30_000 })).stdout.trim();
  const label = browserDecision === "approve" ? "Approve" : "Decline";
  const expected = browserDecision === "approve" ? "approved" : "declined";
  let interaction;
  try {
    const outcome = await promptOverseerInBrowser(request, async url => {
      interaction = (async () => {
        await run("open", url);
        await run("wait", "--text", "Move an overseer designation");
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
  service.registerOverseer(earlier);
  service.setRoomOverseer({ room_id: room.room_id, agent_id: "human:fixture-operator", alias: earlier.alias });
  const pending = service.prepareOverseerTakeover(restarted);
  const fallback = `Set fixture-manager from the operator shell after registering the new inbox.`;
  const realPrompt = process.env.ROOMS_TRY_OVERSEER_PROMPT === "1";
  const observeOnly = realPrompt && process.env.ROOMS_TRY_OVERSEER_OBSERVE === "1";
  if (realPrompt) delete process.env.TT_DISABLE_OVERSEER_PROMPTS;
  if (observeOnly) {
    console.log("Observing the browser launch only. The test page has no approval buttons.");
    let opened = false;
    let fetchedByBrowser = false;
    const outcome = await requestOverseerApproval(pending.request, process.env, {
      observeOnly: true,
      timeoutMs: 15_000,
      onOpened: () => { opened = true; console.log("The operating system accepted the browser open request."); },
      onPageFetched: userAgent => {
        fetchedByBrowser = userAgent?.startsWith("Mozilla/") === true;
        if (fetchedByBrowser) console.log("The browser fetched the loopback approval page.");
      }
    });
    if (!opened || !fetchedByBrowser) {
      throw new Error(typeof outcome === "string" ? `Browser observation incomplete (${outcome}).` : outcome.reason);
    }
    if (service.getRoomOverseer(room.room_id)?.agent_id !== earlier.agent_id) {
      throw new Error("The observation changed the designation.");
    }
    console.log("Observation complete. The earlier designation is still in place.");
  } else {
    const prompt = browserDecision ? runHeadlessBrowser : realPrompt ? requestOverseerApproval : async () => "approved";
    const result = await fulfillOverseerApproval(pending, fallback, prompt);
    const expected = result.overseer_approval === "approved" ? restarted.agent_id : earlier.agent_id;
    if (service.getRoomOverseer(room.room_id)?.agent_id !== expected) throw new Error("Approval did not preserve the expected designation.");
    if (browserDecision && result.overseer_approval !== (browserDecision === "approve" ? "approved" : "declined")) {
      console.error(result.overseer_message);
      process.exitCode = 1;
    } else if (realPrompt && result.overseer_approval !== "approved" && result.overseer_approval !== "declined") {
      console.error(result.overseer_message);
      process.exitCode = 1;
    } else {
      console.log(result.overseer_message);
      if (browserDecision) console.log(`Scratch designation: ${expected}.`);
    }
  }
} finally {
  service.close();
}
JS
