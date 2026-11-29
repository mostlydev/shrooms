#!/usr/bin/env node
// Use an actual pre-rename dist/cli.js (build the old checkout separately).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createSystemProcessInspector } from "../dist/process-utils.js";
import { openSqlite } from "../dist/sqlite.js";

const old = path.resolve(process.argv[2] ?? "");
assert.equal(path.basename(old), "cli.js", "usage: rehearse-old-clients.mjs OLD_DIST/cli.js");
const next = path.resolve("dist/cli.js");
const { TalkingStickService, TalkingStickCommands } = await import(pathToFileURL(path.join(path.dirname(old), "index.js")));
const { runGuardTick } = await import(pathToFileURL(path.join(path.dirname(old), "cli/guardian.js")));
const base = fs.realpathSync(fs.mkdtempSync("/tmp/tt-old-clients-"));
const home = path.join(base, "home");
const data = path.join(base, "data");
const restored = path.join(base, "restored");
const room = path.join(base, "room");
const owner = "human:rehearsal-owner";
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(TT_|TALKING_STICK_|CLAUDE|CODEX_|GROK_|CMUX_|ANTIGRAVITY_|OPENCODE|HERDR_)/.test(key))),
  HOME: home, TALKING_STICK_DATA_DIR: data, TALKING_STICK_DISABLE_SKILL_SYNC: "1",
  TT_NO_AUTO_UPDATE: "1", TT_DISABLE_SERVER_UPGRADE: "1", TT_DISABLE_KEEPER_PROMPTS: "1",
  TT_SUPERVISOR_STATE_DIR: path.join(base, "old"), TT_SERVER_STATE_DIR: path.join(base, "new")
};
const run = (cli, args, dataDir = data) => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], {
  cwd: room, env: { ...env, TALKING_STICK_DATA_DIR: dataDir }, encoding: "utf8", timeout: 15_000
}));
const start = (args) => {
  const child = spawn(process.execPath, [old, ...args], { cwd: room, env, stdio: "pipe" });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status, signal) => resolve({ status, signal, output }));
  });
  return { child, done, output: () => output };
};
const wait = async (test, message) => {
  for (let i = 0; i < 100; i++) {
    if (test()) return;
    await sleep(50);
  }
  throw new Error(message);
};
const stop = async (fixture) => {
  if (!fixture) return;
  if (fixture.child.exitCode === null && fixture.child.signalCode === null) fixture.child.kill("SIGTERM");
  return fixture.done;
};

const guardianInspector = createSystemProcessInspector({ cacheTtlMs: 0 });
let chat, parked, guard, guardianStart, oldService;
try {
  for (const dir of [home, data, room, restored]) fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q", room], { env });
  const joined = run(old, ["join", "--agent", owner]);
  guard = run(old, ["wait", "--claim", "--timeout", "3s", "--agent", owner]);
  assert.equal(guard.status, "your_turn");
  assert.ok(guard.guardian_pid > 1);
  guardianStart = guardianInspector.inspect(guard.guardian_pid)?.startTime;
  run(old, ["notes", "add", "note before rename", "--agent", owner]);
  const parkedAgent = "human:parked-rehearsal";
  run(old, ["join", "--agent", parkedAgent]);
  chat = start(["chat", "--agent", "human:rehearsal-console", "--text"]);
  parked = start(["wait", "--park", "--timeout", "5s", "--agent", parkedAgent, "--json"]);
  await wait(() => chat.output().includes("Talking Stick chat"), "old chat did not attach");
  oldService = new TalkingStickService({ dataDir: data });
  const runtime = { commands: new TalkingStickCommands(oldService) };
  const upgraded = run(next, ["state", "--agent", owner]);
  assert.equal(upgraded.room.room_id, joined.room_id);

  // Exercise the old guardian's actual tick function without waiting five minutes.
  const tick = runGuardTick({ runtime, identity: { agent_id: owner, process_metadata: {} },
    heartbeatInput: { room_id: joined.room_id, expected_turn_id: guard.turn_id, lease_id: guard.lease_id },
    harnessRef: { pid: process.pid, process_started_at: "fixture" },
    inspector: { inspect: () => ({ pid: process.pid, startTime: "fixture" }) } });
  assert.equal(tick, "continue");
  console.log(`Old guardian tick after migration: ${tick}.`);

  chat.child.stdin.write("/who\n");
  const parkedResult = await parked.done;
  const chatResult = await stop(chat);
  assert.equal(parkedResult.status, 1);
  assert.match(parkedResult.output, /no such table: overseer_deliveries/);
  assert.equal(chatResult.status, 1);
  assert.match(chatResult.output, /no such table: (?:room_overseers|overseer_deliveries)/);
  console.log("Old chat after migration:", chatResult.status, chatResult.signal,
    chatResult.output.split("\n").filter(line => /no such|error/i.test(line)).join(" | ") || "(no errors)");
  console.log("Old parked wait after migration:", parkedResult.status, parkedResult.signal, parkedResult.output.trim());
  const snapshot = path.join(data, "rooms.before-keeper-server.sqlite");
  assert.ok(fs.existsSync(snapshot));
  fs.copyFileSync(snapshot, path.join(restored, "rooms.sqlite"));
  assert.equal(run(old, ["state", "--agent", owner], restored).room.room_id, joined.room_id);
  assert.match(JSON.stringify(run(old, ["notes", "list", "--agent", owner], restored)), /note before rename/);
  const db = openSqlite(path.join(data, "rooms.sqlite"), { readonly: true });
  try { assert.equal(db.pragma("integrity_check", { simple: true }), "ok"); }
  finally { db.close(); }
  console.log("Old build could read the restored backup; the live fixture database passed integrity_check.");
} finally {
  await stop(chat);
  await stop(parked);
  oldService?.close();
  if (guard?.guardian_pid) {
    try { run(next, ["release", "--status", "rehearsed", "--next-action", "none", "--agent", owner]); }
    catch { /* The isolated guardian below owns only this fixture. */ }
    if (guardianStart && guardianInspector.inspect(guard.guardian_pid)?.startTime === guardianStart) {
      try { process.kill(guard.guardian_pid, "SIGTERM"); } catch { /* Already exited. */ }
    }
  }
  fs.rmSync(base, { recursive: true, force: true });
}
