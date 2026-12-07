// A room shut down cleanly from a terminal is reopened from the portal: real
// `rooms down`, real portal, real scratch daemon. Nothing here starts a worker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
const request = (route, options = {}) => fetch(url.origin + route, { headers, signal: AbortSignal.timeout(5000), ...options });
const snapshot = async () => {
  const response = await request("/api/v1/snapshot");
  assert.equal(response.status, 200);
  return response.json();
};
let sequence = 0;
const run = async (item, confirmed, expected) => {
  const response = await request("/api/v1/actions/" + item.action, {
    method: "POST", signal: AbortSignal.timeout(45000),
    body: JSON.stringify({ request_id: "reopen-" + (++sequence), args: item.args, ...(confirmed ? { confirmed } : {}) })
  });
  const text = await response.text();
  assert.equal(response.status, expected, item.action + ": " + text);
  return JSON.parse(text);
};
const reopenOf = room => room?.management_menu.find(item => item.action === "room.reopen");
const reasons = room => [...new Set(room.menu.flatMap(menu => menu.choices.map(choice => choice.reason)))];

const starting = await snapshot();
const alpha = starting.rooms.find(room => room.name === "alpha");
const beta = starting.rooms.find(room => room.name === "beta");
assert(alpha && beta);
const find = (view, room) => view.rooms.find(entry => entry.id === room.id);
assert.equal(beta.state, "open");
assert(!reopenOf(beta) && !reopenOf(alpha), "An open room must not offer Reopen room");
assert(beta.agents.some(agent => agent.worker_id === "fixture-beta"), "beta's worker must be running and joined before the shutdown");
console.log("PASS before: beta is open with its worker, and no room offers Reopen room");

// The terminal step, exactly as an operator runs it.
execFileSync(path.join(root, "portal-control"), ["down"], { encoding: "utf8", timeout: 120_000 });
const down = await waitFor(async () => {
  const room = find(await snapshot(), beta);
  return room?.state === "down" ? room : null;
}, "beta to read down in the portal", 30);
const downView = await snapshot();
const worker = downView.workers.find(entry => entry.id === "fixture-beta");
assert(worker, "beta's stopped worker record must still be listed");
assert(!worker.hold, "A clean shutdown leaves the worker without a hold: " + JSON.stringify(worker.hold));
assert(!downView.needs.some(need => need.room_id === beta.id), "A cleanly down room raises no need");
assert.equal(down.management_workers.find(entry => entry.id === "fixture-beta")?.desired, "stopped", "rooms down must stop beta's worker");
console.log("PASS rooms down: beta reads down, its worker is stopped with no hold, and nothing is in the needs list");

const offer = reopenOf(down);
assert(offer, "A down room must offer Reopen room: " + JSON.stringify(down.management_menu.map(item => item.label)));
assert.equal(offer.enabled, true, "Reopen room is disabled: " + offer.reason);
assert.equal(offer.label, "Reopen room");
assert.equal(offer.effect, "Reopen beta");
assert.match(offer.note, /No members are started/);
assert.deepEqual(reasons(down), ["Room down · Reopen room in its menu first"], "Add member must say what to do first");
assert(!reopenOf(find(downView, alpha)), "The open room must still not offer Reopen room");
console.log("PASS the down room's menu offers Reopen room, and Add member says to reopen first");

const refused = await run(offer, false, 409);
assert.equal(refused.code, "confirmation_required");
assert.equal(find(await snapshot(), beta).state, "down", "An unconfirmed reopen must leave the room down");
const answer = await run(offer, true, 200);
assert.equal(answer.ok, true);
assert.equal(answer.result.room_id, beta.id);
const reopened = await waitFor(async () => {
  const room = find(await snapshot(), beta);
  return room?.state === "open" ? room : null;
}, "beta to read open in the portal", 15);
assert(!reopenOf(reopened), "An open room must not offer Reopen room");
assert(!reasons(reopened).some(reason => /^Room down/.test(reason ?? "")), "Add member must no longer say the room is down");
assert.equal(reopened.keeper, beta.keeper, "The room keeps its keeper");
await delay(3000);
const after = await snapshot();
const still = after.workers.find(entry => entry.id === "fixture-beta");
assert(still, "beta's worker record must still be there");
const record = find(after, beta).management_workers.find(entry => entry.id === "fixture-beta");
assert.equal(record?.desired, "stopped", "Reopening must not start the worker");
assert(!still.hold, "Reopening must not leave the worker held");
assert(!find(after, beta).agents.some(agent => agent.worker_id === "fixture-beta" && agent.state !== "lost" && agent.state !== "ended"),
  "Reopening must not bring the worker's member back");
assert(find(after, alpha).agents.some(agent => agent.worker_id === "fixture-alpha"), "alpha and its worker must be untouched");
const again = await run(offer, true, 409);
assert.equal(again.code, "target_active", "A second reopen of an open room is refused");
assert.equal(typeof offer.args.attempt, "string", "The confirmation must name the shutdown it is for");
console.log("PASS Reopen room: one confirmed step opened beta again with its keeper; no worker was started, " +
  "alpha was not touched, and a repeat is refused");

// `rooms down` ended the worker's room membership, which retires its conversation: `rooms server resume`
// refuses it and asks for a fresh restart. Its menu offers that as Start fresh.
const startOf = room => room.management_workers.find(entry => entry.id === "fixture-beta")?.menu
  .find(item => item.action === "worker.restart" && item.args.fresh === 1);
const downStart = startOf(down);
assert(downStart, "A worker stopped by the shutdown must list Start fresh: " + JSON.stringify(down.management_workers));
assert.equal(downStart.enabled, false, "Start fresh must be off while the room is down");
assert.equal(downStart.reason, "Room down · Reopen room first");

assert(startOf(find(after, beta)), "The reopened room's stopped worker must offer Start fresh");
// The stopped process may take a moment to be recorded as ended; until then the entry reads "Still stopping".
let lastReason = null;
const start = await waitFor(async () => {
  const item = startOf(find(await snapshot(), beta));
  lastReason = item?.reason ?? null;
  return item?.enabled ? item : null;
}, "Start fresh to be offered for beta's stopped worker", 40).catch(error => { throw new Error(`${error.message} (last reason: ${lastReason})`); });
assert.equal(start.label, "Start fresh");
assert.equal(start.effect, "Start fixture-beta in a new conversation");
assert.equal((await run(start, false, 409)).code, "confirmation_required");
const stale = await run({ ...start, args: { ...start.args, desired_version: start.args.desired_version - 1 } }, true, 409);
assert.equal(stale.code, "target_active", "A request for an earlier state of the worker is refused");
const started = await run(start, true, 200);
assert.equal(started.result.desired, "running");
const live = await waitFor(async () => {
  const room = find(await snapshot(), beta);
  return room?.agents.find(agent => agent.worker_id === "fixture-beta" && !["lost", "ended", "unknown"].includes(agent.state)) ?? null;
}, "beta's worker to join the room again", 60);
const final = await snapshot();
assert(!final.workers.find(entry => entry.id === "fixture-beta")?.hold, "The started worker must not be held");
assert(!final.needs.some(need => need.subject_id === "fixture-beta"), "The started worker must raise no need");
assert.equal((await run(start, true, 409)).code, "target_active", "The same request a second time is refused");
console.log(`PASS Start fresh: one confirmed step started beta's stopped worker in a new conversation; it joined the room again (${live.state}) ` +
  "with no hold; a stale request and a repeat are refused, and the entry was off while the room was down");
