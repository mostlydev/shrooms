import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { MAX_PROTOCOL_LINE_BYTES, spawnManagedProcess, type ManagedProcess } from "../src/supervisor/adapters/process.js";

interface Run { lines: string[]; overflows: number; exit: Promise<void>; child: ManagedProcess }

async function run(script: string, maxLineBytes?: number): Promise<Run> {
  const lines: string[] = [];
  let overflows = 0;
  let exited!: () => void;
  const exit = new Promise<void>((resolve) => { exited = resolve; });
  const child = await spawnManagedProcess({
    command: process.execPath, args: ["-e", script], cwd: process.cwd(), env: { PATH: process.env.PATH ?? "" },
    onSpawn: () => {}, onLine: (line) => { lines.push(line); }, onExit: () => exited(),
    onOverflow: () => { overflows += 1; }, ...(maxLineBytes === undefined ? {} : { maxLineBytes })
  });
  return { lines, get overflows() { return overflows; }, exit, child };
}

describe("managed process output", () => {
  test("a tool result larger than a big source file arrives as one line (#315)", async () => {
    // 1.5 MB in one line, written in pieces so it spans many chunks, then an ordinary frame.
    const result = await run(`
      const piece = "x".repeat(64 * 1024);
      process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"text":"');
      for (let i = 0; i < 24; i += 1) process.stdout.write(piece);
      process.stdout.write('"}}\\n{"jsonrpc":"2.0","id":1,"result":{}}\\n');
    `);
    await result.exit;
    expect(result.overflows).toBe(0);
    expect(result.lines).toHaveLength(2);
    expect(Buffer.byteLength(result.lines[0])).toBeGreaterThan(1.5 * 1024 * 1024);
    expect(JSON.parse(result.lines[1])).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(MAX_PROTOCOL_LINE_BYTES).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  });

  test("a line past the limit is still an overflow, whether or not it ever ends", async () => {
    const ended = await run(`process.stdout.write("y".repeat(4096) + "\\n"); setTimeout(() => {}, 5000);`, 1024);
    await ended.exit;
    expect(ended.overflows).toBe(1);
    expect(ended.lines).toEqual([]);

    const endless = await run(`process.stdout.write("z".repeat(4096)); setTimeout(() => {}, 5000);`, 1024);
    await endless.exit;
    expect(endless.overflows).toBe(1);
    expect(endless.lines).toEqual([]);
  });

  test("the limit counts bytes, not characters, on a line that has not ended", async () => {
    // 400 three-byte characters with no newline: 400 characters but 1200 bytes, over a 1024-byte limit.
    const partial = await run(`process.stdout.write("\\u20ac".repeat(400)); setTimeout(() => {}, 5000);`, 1024);
    await partial.exit;
    expect(partial.overflows).toBe(1);
    expect(partial.lines).toEqual([]);

    // The same, made only of multi-byte whitespace, which trim() would otherwise hide at end of output.
    const blank = await run(`process.stdout.write("\\u3000".repeat(400));`, 1024);
    await blank.exit;
    expect(blank.overflows).toBe(1);
  });

  test("multi-byte text within the byte limit is not refused early", async () => {
    // 300 three-byte characters: 900 bytes, under a 1024-byte limit.
    const result = await run(`process.stdout.write("\\u20ac".repeat(300) + "\\n");`, 1024);
    await result.exit;
    expect(result.overflows).toBe(0);
    expect(result.lines).toEqual(["€".repeat(300)]);
  });
});

test.skipIf(process.platform === "win32").each([true, false])(
  "waits for the owned group after a refused signal (exits after EOF %s)", async (exits) => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "tt-managed-eperm-"));
    const release = path.join(fixture, "release");
    const realKill = process.kill.bind(process);
    const child = await run(`
      const fs = require("node:fs");
      process.stdin.on("end", () => {
        const poll = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(release)})) clearInterval(poll);
        }, 10);
      });
      process.stdin.resume();
      process.stdout.write("ready\\n");
    `);
    const signals: NodeJS.Signals[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid !== -child.child.pid || (signal !== "SIGTERM" && signal !== "SIGKILL")) return realKill(pid, signal);
      signals.push(signal);
      if (exits) fs.writeFileSync(release, "");
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    try {
      await expect.poll(() => child.lines).toEqual(["ready"]);
      const stop = child.child.stop(600);
      if (exits) {
        await expect(stop).resolves.toBeUndefined();
        await child.exit;
      } else {
        await expect(stop).rejects.toThrow("SIGTERM was refused (EPERM)");
        expect(child.child.alive()).toBe(true);
      }
      expect(signals).toEqual(["SIGTERM"]);
    } finally {
      kill.mockRestore();
      if (child.child.alive()) realKill(-child.child.pid, "SIGKILL");
      await child.exit;
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
);
