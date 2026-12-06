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
    method: "POST", body: JSON.stringify({ request_id: "proof-" + (++sequence), args: item.args, ...(confirmed ? { confirmed } : {}) })
  });
  assert.equal(response.status, expected, item.action + ": " + await response.text());
};
const starting = await snapshot();
const alpha = starting.rooms.find(room => room.name === "alpha");
const beta = starting.rooms.find(room => room.name === "beta");
assert(alpha && beta);
const findAlpha = view => view.rooms.find(room => room.id === alpha.id);
const menu = (room, action) => room?.management_menu.find(item => item.action === action);
const stop = alpha.agents.find(agent => agent.worker_id === "fixture-alpha")?.menu.find(item => item.action === "worker.stop");
assert.equal(menu(alpha, "room.delete")?.enabled, false);
const archiveRun = process.env.PORTAL_E2E_ARCHIVE === "1";
if (archiveRun) {
  const archive = menu(alpha, "room.archive");
  assert.equal(archive?.enabled, false);
  await run(archive, false, 409);
  assert(findAlpha(await snapshot()), "Archive must refuse the running worker");
}
await run(stop, true);
const stopped = await waitFor(async () => {
  const room = findAlpha(await snapshot());
  const worker = room?.management_workers.find(entry => entry.id === "fixture-alpha") ??
    room?.agents.find(entry => entry.worker_id === "fixture-alpha");
  const action = worker?.menu.find(item => item.action === "worker.remove");
  return action?.enabled && action;
}, "fixture-alpha to stop", 70);
if (archiveRun) {
  const archive = menu(findAlpha(await snapshot()), "room.archive");
  assert.equal(archive?.enabled, true, `Archive still disabled: ${archive?.reason}`);
  await run(archive);
  const hidden = await snapshot();
  assert(!findAlpha(hidden), "Archived room must leave active rooms");
  assert(!hidden.needs.some(need => need.room_id === alpha.id), "Archived rooms do not raise needs");
  const keeper = hidden.keepers.find(keeper => keeper.alias === "fixture-keeper");
  assert(keeper && !keeper.rooms.includes(alpha.id) && keeper.rooms.includes(beta.id));
  const archived = hidden.archived_rooms.find(room => room.id === alpha.id);
  await run(menu(archived, "room.restore"));
  const restored = findAlpha(await snapshot());
  assert(restored, "Restore must bring back the exact room ID");
  assert.equal(restored.keeper, "fixture-keeper");
  assert(restored.management_workers.some(worker => worker.id === "fixture-alpha" && worker.desired === "stopped"),
    "Restore must not start or drop the stopped worker");
  assert.equal(menu(restored, "room.delete")?.enabled, false);
  assert(fs.existsSync(path.join(root, "room", ".talking-stick", "room.toml")));
  console.log("PASS archive actions: active worker refused; alpha hidden and restored with keeper, file and stopped record intact.");
  process.exit(0);
}
assert.equal(menu(findAlpha(await snapshot()), "room.delete")?.enabled, false);
await run(stopped, true);
const afterRemove = await snapshot();
const unassign = afterRemove.keepers.find(keeper => keeper.alias === "fixture-keeper")
  ?.menu.find(item => item.args.room_id === alpha.id);
await run(unassign);
const target = findAlpha(await snapshot());
assert(target, "Stop and Remove must not retire the room");
const deletion = menu(target, "room.delete");
assert.equal(deletion?.enabled, true, `Delete still disabled: ${deletion?.reason}`);
await run(deletion, false, 409);
assert(findAlpha(await snapshot()), "Unconfirmed Delete must leave alpha");
await run(deletion, true);
const after = await snapshot();
assert(!findAlpha(after), "Confirmed Delete must remove alpha");
assert.equal(after.rooms.find(room => room.id === beta.id)?.keeper, "fixture-keeper");
assert(after.keepers.some(keeper => keeper.alias === "fixture-keeper"));
assert(fs.existsSync(path.join(root, "room", ".talking-stick", "room.toml")));
console.log("PASS management actions: alpha stopped, worker removed, keeper unassigned, confirmed Delete removed alpha only. Room file preserved.");
