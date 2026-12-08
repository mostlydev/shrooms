#!/usr/bin/env bash
# Rehearse the set-wide keeper approval views (rooms set show, rooms status <set>, chat /set)
# without touching live rooms, real HOME, a server, launchd or a browser.
set -euo pipefail

: "${TRY_WORK:?Run this scenario with scripts/try-pr.}"
: "${TRY_ROOM:?Run this scenario with scripts/try-pr.}"
: "${TRY_CLONE:?Run this scenario with scripts/try-pr.}"

case "$(cd "$TRY_WORK" && pwd -P)" in
  /tmp/*|/private/tmp/*) ;;
  *) echo "The set-keeper scenario needs a scratch directory under /tmp." >&2; exit 1 ;;
esac
if [ "$(pwd -P)" != "$(cd "$TRY_ROOM" && pwd -P)" ] ||
   [ "$TRY_ROOM" != "$TRY_WORK/room" ] ||
   [ "${TALKING_STICK_DATA_DIR:-}" != "$TRY_WORK/data" ] ||
   { [ "${TT_SERVER_STATE_DIR:-}" != "$TRY_WORK/server" ] &&
     [ "${TT_SUPERVISOR_STATE_DIR:-}" != "$TRY_WORK/supervisor" ]; }; then
  echo "Use the isolated paths from scripts/try-pr." >&2
  exit 1
fi
source "$TRY_CLONE/scripts/try-server-scratch.sh"
unset TT_ROOM TT_SERVER_ENDPOINT TT_SERVER_TOKEN TT_SERVER_WORKER_ID TT_SERVER_SESSION_ID
export TALKING_STICK_DISABLE_SKILL_SYNC=1 TT_NO_AUTO_UPDATE=1 TT_DISABLE_KEEPER_PROMPTS=1

# Folders: api (open, no keeper), web (open, kept by try-other), docs (not open yet), extra (added later).
for name in api web docs extra; do
  mkdir -p "$TRY_WORK/workspaces/$name"
  git -C "$TRY_WORK/workspaces/$name" init --quiet
done

# Invoke the scratch PR build directly so shell-startup PATH shims cannot shadow it.
TT="$TRY_WORK/bin/tt"
ROOMS="$TRY_WORK/bin/rooms"
"$TT" join "$TRY_ROOM" --agent human:try-lead --json >/dev/null

case "${ROOMS_TRY_KEEPER_HEADLESS:-}" in
  "") ;;
  approve|decline)
    [ "${ROOMS_TRY_KEEPER_PROMPT:-}" != "1" ] ||
      { echo "Use ROOMS_TRY_KEEPER_HEADLESS without ROOMS_TRY_KEEPER_PROMPT." >&2; exit 1; }
    cat <<TEXT
ROOMS_TRY_KEEPER_HEADLESS=$ROOMS_TRY_KEEPER_HEADLESS: a HEADLESS Chrome, driven by agent-browser, loads the real set
approval page on loopback and clicks the button. No window or tab opens. Only this scratch directory changes.
TEXT
    ;;
  *) echo "ROOMS_TRY_KEEPER_HEADLESS must be approve or decline." >&2; exit 1 ;;
esac

if [ "${ROOMS_TRY_KEEPER_PROMPT:-}" = "1" ]; then
  cat <<'TEXT'
ROOMS_TRY_KEEPER_PROMPT=1: this opens a headed Chrome with a scratch profile for the set approval page
(loopback only, 90 seconds). The window gets --use-mock-keychain and --password-store=basic.
It does not open the default browser or the real Chrome profile.
It names keeper fixture-set-keeper and lists the four folders of set "prompt".
Approve or Decline there; nothing outside this scratch directory changes either way.
TEXT
fi

# Seed through the built service. Keeper inboxes are bound to this node process, as in keeper-approval.sh.
node --input-type=module - <<'JS'
import fs from "node:fs";
import path from "node:path";
import { hostname } from "node:os";
const dist = process.env.TRY_CLONE + "/dist/";
const { TalkingStickService } = await import(dist + "index.js");
const { getCurrentProcessStartedAt } = await import(dist + "process-utils.js");
const work = (name) => fs.realpathSync(path.join(process.env.TRY_WORK, "workspaces", name));
const startedAt = getCurrentProcessStartedAt();
const caller = (id) => ({ alias: id, agent_id: `codex:${id}`, endpoint: {
  transport: "codex_queue", address: id, host_id: hostname(), harness_session_id: `harness:${id}`,
  pid: process.pid, process_started_at: startedAt, secret: null
} });
const operator = "human:try-operator";
const service = new TalkingStickService({ dataDir: process.env.TALKING_STICK_DATA_DIR });
try {
  service.registerKeeper(caller("try-keeper"));
  service.registerKeeper(caller("try-other"));
  service.openRoom({ context_path: work("api") });
  const web = service.openRoom({ context_path: work("web") });
  service.setRoomKeeper({ room_id: web.room_id, agent_id: operator, alias: "try-other" });
  const save = (name, folders) => service.saveRoomSet({ name, members: folders.map((folder) => ({ canonical_path: work(folder) })) });

  // approved: the operator-shell equivalent of approving the page (rooms keeper set try-keeper --set approved).
  save("approved", ["api", "web", "docs"]);
  service.setSetKeeper({ set_name: "approved", agent_id: operator, alias: "try-keeper" });
  // renew: approved for api and docs, then re-saved with extra added.
  save("renew", ["api", "docs"]);
  service.setSetKeeper({ set_name: "renew", agent_id: operator, alias: "try-keeper" });
  save("renew", ["api", "docs", "extra"]);
  // bare: never approved.
  save("bare", ["docs", "extra"]);

  const headless = process.env.ROOMS_TRY_KEEPER_HEADLESS;
  if (headless) {
    // The real page and the real loopback server, clicked by a headless Chrome.
    const { promptKeeperInBrowser } = await import(dist + "keeper-approval.js");
    const { fulfillKeeperApproval, describeSetKeeperOutcome } = await import(dist + "cli/keeper-approval.js");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    // extra is open and has no keeper, so approving must designate exactly that room.
    const extra = service.openRoom({ context_path: work("extra") });
    save("prompt", ["api", "web", "docs", "extra"]);
    const keeper = caller("fixture-set-keeper");
    const prepared = service.prepareSetKeeperDesignation({ ...keeper, set_name: "prompt", automatic: false });
    if (prepared.kind !== "pending") throw new Error(`Expected a pending approval, got ${prepared.kind}.`);
    const config = process.env.TRY_WORK + "/headless-browser.json";
    fs.writeFileSync(config, "{}");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_BROWSER_")));
    const executable = process.env.ROOMS_TRY_CHROME ??
      (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "");
    const { pathToFileURL } = await import("node:url");
    const { agentBrowserScratchArgs } = await import(pathToFileURL(process.env.TRY_CLONE + "/scripts/try/chrome-launch.mjs").href);
    const flags = ["--config", config, "--namespace", path.basename(process.env.TRY_WORK), "--session", "set-approval",
      "--headed", "false", ...agentBrowserScratchArgs(process.env.TRY_WORK),
      ...(executable ? ["--executable-path", executable] : [])];
    const run = async (...args) => (await promisify(execFile)("agent-browser", [...flags, ...args], { env, timeout: 30_000 })).stdout.trim();
    const label = headless === "approve" ? "Approve" : "Decline";
    let interaction;
    const clickInHeadlessChrome = async (request) => {
      try {
        return await promptKeeperInBrowser(request, async (url) => {
          interaction = (async () => {
            await run("open", url);
            await run("wait", "--text", "Designate a keeper for set prompt");
            for (const folder of ["api", "web", "docs", "extra"]) await run("wait", "--text", work(folder));
            await run("find", "role", "button", "click", "--name", label);
            const response = headless === "approve"
              ? "You approved this request. Check the rooms command for the result."
              : "Declined. You can close this page.";
            await run("wait", "--text", response);
            console.log(`Headless Chrome saw all four folder paths and clicked ${label}. Page response: ${response}`);
          })();
          await interaction;
        });
      } finally {
        if (interaction) await run("close");
      }
    };
    const result = await fulfillKeeperApproval(prepared.pending,
      "Run rooms keeper set fixture-set-keeper --set prompt from the operator shell.", clickInHeadlessChrome);
    console.log(result.keeper_message);
    if (prepared.pending.outcome) console.log(describeSetKeeperOutcome(prepared.pending.outcome));
    const expected = headless === "approve" ? "approved" : "declined";
    if (result.keeper_approval !== expected) throw new Error(`Expected ${expected}, got ${result.keeper_approval}.`);
    const api = service.getRoomKeeper(service.openRoom({ context_path: work("api") }).room_id);
    const kept = service.getRoomKeeper(web.room_id);
    const approval = service.getSetKeeper("prompt");
    console.log(`Scratch state after ${label}: set approval ${approval?.keeper ? `held by ${approval.keeper.alias}` : "none"}; ` +
      `api keeper ${api?.agent_id ?? "none"}; web keeper ${kept?.agent_id ?? "none"}.`);
    const gained = service.getRoomKeeper(extra.room_id);
    console.log(`extra (open, no keeper before): keeper ${gained?.agent_id ?? "none"}.`);
    if (headless === "approve" && gained?.agent_id !== "codex:fixture-set-keeper") throw new Error("The keeperless room was not designated.");
    if (headless === "decline" && gained) throw new Error("A declined request designated a room.");
    if (kept?.agent_id !== "codex:try-other") throw new Error("Another keeper's room changed.");
    if (headless === "decline" && approval?.keeper) throw new Error("A declined request recorded an approval.");
    if (headless === "approve" && approval?.keeper?.alias !== "fixture-set-keeper") throw new Error("An approved request recorded nothing.");
  } else if (process.env.ROOMS_TRY_KEEPER_PROMPT === "1") {
    const { promptKeeperInBrowser } = await import(dist + "keeper-approval.js");
    const { fulfillKeeperApproval, describeSetKeeperOutcome } = await import(dist + "cli/keeper-approval.js");
    const { pathToFileURL } = await import("node:url");
    const { openScratchChrome } = await import(pathToFileURL(process.env.TRY_CLONE + "/scripts/try/chrome-launch.mjs").href);
    save("prompt", ["api", "web", "docs", "extra"]);
    const prepared = service.prepareSetKeeperDesignation({ ...caller("fixture-set-keeper"), set_name: "prompt", automatic: false });
    if (prepared.kind !== "pending") throw new Error(`Expected a pending approval, got ${prepared.kind}.`);
    delete process.env.TT_DISABLE_KEEPER_PROMPTS;
    const result = await fulfillKeeperApproval(prepared.pending,
      "Run rooms keeper set fixture-set-keeper --set prompt from the operator shell.",
      (request) => promptKeeperInBrowser(request, (url, signal) => openScratchChrome(process.env.TRY_WORK, url, signal)));
    console.log(result.keeper_message);
    if (prepared.pending.outcome) console.log(describeSetKeeperOutcome(prepared.pending.outcome));
  }
} finally {
  service.close();
}
JS

for set in approved renew bare; do
  echo "== rooms set show $set"
  "$ROOMS" set show "$set" --text
  echo
done
echo "== rooms status renew (header)"
"$ROOMS" status renew --text | sed -n '1,4p'
echo

cat <<'TEXT'
What to look for:
  - rooms set show approved: "Keeper: try-keeper approved since <time> · 1 room kept by another keeper"
    and "kept by try-other: .../workspaces/web".
  - rooms set show renew: "Keeper: try-keeper · approval needs renewing: 1 new folder", then "new: .../workspaces/extra"
    and the renew command "rooms keeper set try-keeper --set renew".
  - rooms set show bare: "Keeper: no keeper approved".
  - In tt chat, type /set and pick each set: the line under the "Set <name>" header shows the same keeper state
    ("approval needs renewing" in the warn color), with a blank row between the chat stream and the panel.
    On a window narrower than 80 columns the line is short and not cut off: "Keeper: try-keeper approved · 1 with other keeper",
    "Keeper: renew, 1 new · try-keeper", "Keeper: no keeper approved".
  - /who in the api room shows keeper try-keeper; web keeps try-other.
Fail if:
  - Any room from outside $TRY_WORK appears, extra has a keeper, web's keeper changed, or the /set panel lost
    its blank separator row.
This scenario opens no browser by default. ROOMS_TRY_KEEPER_HEADLESS=approve (or decline) loads the real approval
page in a headless Chrome and clicks; ROOMS_TRY_KEEPER_PROMPT=1 opens an isolated headed Chrome for a person.
TEXT
