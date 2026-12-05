import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { lastTurnTool, readTurnLog, removeWorkerTurnLog, TURN_LOG_EVENT_BYTES, TURN_LOG_MAX_BYTES,
  TURN_LOG_MAX_EVENTS, TurnLog, workerTurnLogPath } from "../src/server/turn-log.js";

const folders: string[] = [];
const at = "2026-12-05T10:00:00.000Z";
afterEach(() => { for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-turn-log-"));
  folders.push(dir);
  return { dir, file: workerTurnLogPath(dir, "worker") };
}

test("rotates to current and previous turn with stable cursors and removes the file with the worker", () => {
  const { dir, file } = fixture();
  expect(readTurnLog(file)).toBeNull();
  new TurnLog(file, at).append("text", at, { text: "first" });
  new TurnLog(file, at).append("tool_started", at, { tool: "shell", text: "second" });
  expect(lastTurnTool(readTurnLog(file))).toBe("shell");
  new TurnLog(file, at).append("text", at, { text: "third" });
  expect(lastTurnTool(readTurnLog(file))).toBeNull();
  expect(readTurnLog(file)?.events.map(e => [e.seq, e.text])).toEqual(
    [[3, undefined], [4, "second"], [5, undefined], [6, "third"]]);
  if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  fs.writeFileSync(`${file}.tmp`, "partial replacement", { mode: 0o600 });
  removeWorkerTurnLog(dir, "worker");
  expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  expect(readTurnLog(file)).toBeNull();
});

test("bounds JSONL bytes, UTF-8 events, and compacts oldest first with a drop marker", () => {
  const { file } = fixture();
  const log = new TurnLog(file, at);
  log.append("tool_started", at, { tool: "shell" });
  const text = '🍄"\n'.repeat(10000);
  for (let i = 0; i < 155; i++) {
    log.append("tool_output", at, { text: `event ${i} ${text}` });
    expect(fs.statSync(file).size).toBeLessThanOrEqual(TURN_LOG_MAX_BYTES);
  }
  const state = readTurnLog(file)!;
  expect(state.header.through).toBeGreaterThan(0);
  expect(state.header.dropped).toBe(state.events[0]!.seq - 1);
  expect(state.events.at(-1)?.text).toMatch(/^event 154 .*\[truncated\]$/s);
  expect(lastTurnTool(state)).toBe("shell");
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(1);
  expect(lines.every(line => Buffer.byteLength(line) + 1 <= TURN_LOG_EVENT_BYTES)).toBe(true);
});

test("caps short events by count even without hitting byte limit", () => {
  const { file } = fixture();
  const log = new TurnLog(file, at);
  for (let i = 0; i < TURN_LOG_MAX_EVENTS + 10; i++) log.append("text", at, { text: String(i) });
  const result = readTurnLog(file)!;
  expect(result.events.length + 1).toBeLessThanOrEqual(TURN_LOG_MAX_EVENTS);
  expect(result.header.through).toBe(result.events[0]!.seq - 1);
  expect(result.events.at(-1)?.text).toBe(String(TURN_LOG_MAX_EVENTS + 9));
});

test.skipIf(process.platform === "win32")("never follows a log symlink or reads a public file", () => {
  const { dir, file } = fixture();
  const target = path.join(dir, "other");
  fs.writeFileSync(target, "", { mode: 0o644 });
  fs.chmodSync(target, 0o644);
  fs.symlinkSync(target, file);
  expect(() => readTurnLog(file)).toThrow();
  expect(() => new TurnLog(file, at)).toThrow();
  fs.unlinkSync(file);
  fs.renameSync(target, file);
  expect(() => readTurnLog(file)).toThrow(/private/);
});
