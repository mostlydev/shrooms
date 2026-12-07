// Exercise the real portal and daemon against the management scenario's scratch profile.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = fs.realpathSync(process.env.TRY_WORK);
const dir = path.join(root, "data", "portal-launch");
assert.match(root, /^\/(?:private\/)?tmp\/shrooms-try-[^/]+$/);
assert.equal(process.env.HOME, path.join(root, "home"));
assert.equal(process.env.TALKING_STICK_DATA_DIR, path.join(root, "data"));
assert.equal(process.env.TT_SERVER_STATE_DIR, path.join(root, "server"));

async function waitFor(read, label, seconds = 15) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(250);
  }
  throw new Error("Timed out waiting for " + label);
}

const file = await waitFor(() => fs.existsSync(dir) &&
  fs.readdirSync(dir).find(name => /^launch-[a-f0-9]+\.html$/.test(name)), "portal launch file");
const html = fs.readFileSync(path.join(dir, file), "utf8");
const launch = html.match(/action="(http:\/\/127\.0\.0\.1:[0-9]+\/launch)"/)?.[1];
const code = html.match(/name="code" value="([a-f0-9]+)"/)?.[1];
assert(launch && code, "Expected the scratch localhost launch form");
const url = new URL(launch);
const launched = await fetch(url, { method: "POST", body: new URLSearchParams({ code }), signal: AbortSignal.timeout(5000) });
assert.equal(launched.status, 200);
const token = (await launched.text()).match(/"rooms\.portal\.token", "([a-f0-9]+)"/)?.[1];
assert(token, "Expected a scratch portal token");

const headers = { Origin: url.origin, "X-Portal-Token": token, "Content-Type": "application/json" };
const request = (route, options = {}) => fetch(url.origin + route, {
  headers, signal: AbortSignal.timeout(5000), ...options
});
const snapshot = async () => {
  const response = await request("/api/v1/snapshot");
  assert.equal(response.status, 200);
  return response.json();
};
let sequence = 0;
const run = async (item, confirmed = false, expected = 200) => {
  assert(item?.action, "Missing action from snapshot");
  const response = await request("/api/v1/actions/" + item.action, {
    method: "POST", signal: AbortSignal.timeout(45000),
    body: JSON.stringify({ request_id: "proof-" + (++sequence), args: item.args, ...(confirmed ? { confirmed } : {}) })
  });
  const text = await response.text();
  assert.equal(response.status, expected, item.action + ": " + text);
  return JSON.parse(text);
};
const starting = await snapshot();
const alpha = starting.rooms.find(room => room.name === "alpha");
const beta = starting.rooms.find(room => room.name === "beta");
assert(alpha && beta);
const findAlpha = view => view.rooms.find(room => room.id === alpha.id);
const menu = (room, then) => room?.management_menu.find(item => item.action === "room.close" && item.args.then === then);
const archiveRun = process.env.PORTAL_E2E_ARCHIVE === "1";
const then = archiveRun ? "archive" : "delete";
assert.deepEqual(alpha.management_menu.map(item => item.label), ["Close room", "Delete room"]);
assert(alpha.agents.some(agent => agent.worker_id === "fixture-alpha"), "alpha's worker must be running and joined");
const close = menu(alpha, then);
assert.equal(close?.enabled, true, `${close?.label} is disabled: ${close?.reason}`);
assert.match(close.note, archiveRun ? / is told, then stopped; any work in progress is interrupted\. /
  : / is told, then stopped and removed; any work in progress is interrupted\. /,
  "The confirmation must say the running worker is told and interrupted");
if (archiveRun) assert.match(close.note, / stays with the room, stopped, to start again after Restore\. /,
  "The Close confirmation must say the worker is kept");
assert.match(close.note, archiveRun ? /Restore brings it back\.$/ : /deleted for good\. Folder files stay\.$/);
await run(close, false, 409);
const untouched = findAlpha(await snapshot());
assert(untouched?.agents.some(agent => agent.worker_id === "fixture-alpha"), "An unconfirmed close must leave alpha and its worker alone");
const began = Date.now();
const answer = await run(close, true);
const took = `${((Date.now() - began) / 1000).toFixed(1)}s`;
assert.equal(answer.ok, true);
assert.equal(answer.result.outcome, archiveRun ? "archived" : "deleted");
assert.equal(answer.result.members.length, 1);
const [stoppedWorker] = answer.result.members;
assert.equal(stoppedWorker.id, "fixture-alpha");
assert.equal(stoppedWorker.result, archiveRun ? "stopped, record kept" : "stopped and removed");
// The server accepts a worker's notice into its input queue; the worker reads it at its next step.
assert(["told", "notice queued"].includes(stoppedWorker.told), `The worker's member must be told before it is stopped: ${stoppedWorker.told}`);
const heard = path.join(root, "alpha.heard-closing");
assert(fs.existsSync(heard), "alpha's worker must receive the closing notice in its prompt before it is stopped");
assert.match(fs.readFileSync(heard, "utf8"), archiveRun ? /^The operator is closing this room\./ : /^The operator is deleting this room\./);
assert(!fs.existsSync(path.join(root, "beta.heard-closing")), "Another room's worker must not be told");
const waited = Date.now() - began;
assert(waited >= Number(process.env.TT_ROOM_CLOSE_NOTICE_MS ?? 5000), `Members must get the notice period before the stop (took ${waited}ms)`);
const after = await snapshot();
assert(!findAlpha(after), "A confirmed close must take alpha off the fleet");
// An archived room's workers are off the fleet with it; a deleted room's are gone.
assert(!after.workers.some(worker => worker.id === "fixture-alpha"), "alpha's worker must be off the fleet");
const other = after.rooms.find(room => room.id === beta.id);
assert.equal(other?.keeper, "fixture-keeper");
assert(other.agents.some(agent => agent.worker_id === "fixture-beta" && agent.state !== "lost"), "beta's worker must still be running");
assert(after.keepers.some(keeper => keeper.alias === "fixture-keeper"));
assert(fs.existsSync(path.join(root, "room", ".talking-stick", "room.toml")), "Folder files must stay");
if (archiveRun) {
  assert(!after.needs.some(need => need.room_id === alpha.id), "Archived rooms do not raise needs");
  const keeper = after.keepers.find(entry => entry.alias === "fixture-keeper");
  assert(keeper && !keeper.rooms.includes(alpha.id) && keeper.rooms.includes(beta.id));
  const archived = after.archived_rooms.find(room => room.id === alpha.id);
  // The kept record is what Delete on the archived room would remove, and its confirmation names it.
  const archivedDelete = archived?.management_menu.find(item => item.label === "Delete");
  assert.equal(archivedDelete?.action, "room.close", "Delete on the archived room must remove its kept worker in the same step");
  assert.match(archivedDelete.note ?? "", /^Removes fixture-alpha, no longer running\. /, "Close must keep alpha's worker record, stopped");
  await run(archived?.management_menu.find(item => item.action === "room.restore"));
  const restored = findAlpha(await snapshot());
  assert(restored, "Restore must bring back the exact room ID");
  assert.equal(restored.keeper, "fixture-keeper");
  assert.deepEqual(restored.agents.map(agent => agent.id), [],
    "Restore must bring back a room with nobody in it: the stopped worker's member left with the close");
  assert.doesNotMatch(menu(restored, "archive")?.note ?? "", /no longer running/, "No ended member is left to clear away");
  // The worker's record was kept, stopped. Its conversation ended when its member left, so its menu offers Start fresh.
  assert.deepEqual(restored.management_workers.map(worker => [worker.id, worker.desired]), [["fixture-alpha", "stopped"]],
    "Restore must bring the kept worker back, stopped");
  const startOf = room => room?.management_workers.find(worker => worker.id === "fixture-alpha")?.menu
    .find(item => item.action === "worker.restart" && item.args.fresh === 1);
  let lastReason = "";
  let start;
  for (const deadline = Date.now() + 40000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 250))) {
    start = startOf(findAlpha(await snapshot()));
    lastReason = start?.reason ?? "not offered";
    if (start?.enabled) break;
  }
  assert(start?.enabled, "The kept worker must offer Start fresh after Restore (last reason: " + lastReason + ")");
  assert.equal(start.label, "Start fresh");
  await run(start, false, 409);
  const started = await run(start, true);
  assert.equal(started.result.desired, "running");
  let live;
  for (const deadline = Date.now() + 40000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 250))) {
    live = findAlpha(await snapshot())?.agents.find(agent => agent.worker_id === "fixture-alpha" && agent.state !== "lost");
    if (live) break;
  }
  assert(live, "The started worker must join the restored room again");
  console.log(`PASS Close room (${took}, worker ${stoppedWorker.told}): one confirmed step told alpha's worker, then stopped it and archived alpha, keeping its record; ` +
    `Restore brought the room back with its keeper, nobody in it and the worker stopped. Beta, its worker and the room file were not touched.`);
  console.log(`PASS Start fresh after Restore: one confirmed step started alpha's kept worker in a new conversation; it joined the room again (${live.state}).`);
} else {
  assert(!after.archived_rooms.some(room => room.id === alpha.id), "A deleted room is not archived");
  console.log(`PASS Delete room (${took}, worker ${stoppedWorker.told}): one confirmed step told alpha's worker, then stopped and removed it and deleted alpha. ` +
    "Beta, its worker, the keeper and the room file were not touched.");
}
