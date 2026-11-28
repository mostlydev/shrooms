import { describe, expect, test } from "vitest";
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
