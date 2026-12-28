// Run from an isolated POSIX checkout. Each child has a separate disposable home.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, loadavg } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const cycles = Number(process.argv[2] ?? 2);
const seconds = Number(process.argv[3] ?? 30);
if (![cycles, seconds].every(Number.isInteger) || cycles < 1 || cycles > 20 || seconds < 5 || seconds > 600)
  throw Error("Expected cycles (1–20) and seconds (5–600)");

function summarize(label, samples) {
  for (const [kind, field] of [["paint","ms"], ["control","ms"], ["http","ms"], ["snapshot","ms"],
    ["intake","issueDelay"], ["intake","senderLag"], ["intake","daemonLag"],
    ["intake","toWrite"], ["intake","wireWait"], ["intake","handler"],
    ["intake","roundtrip"], ["intake","receipt"]]) {
    const rows = samples.filter(row => row.kind === kind);
    if (!rows.length) continue;
    const values = rows.map(row => row[field]?.ms ?? row[field]).filter(v => v >= 0).sort((a,b) => a-b);
    const percentile = p => values[Math.ceil(values.length * p) - 1];
    const rss = rows.map(row => row.rss).filter(Number.isFinite);
    console.log(JSON.stringify({ label, kind, field, count: values.length, missing: rows.length - values.length,
      p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: values.at(-1),
      over250: values.filter(ms => ms > 250).length,
      rssFirstPeakLast: rss.length ? [rss[0], Math.max(...rss), rss.at(-1)] : undefined,
      peakQueue: field === "receipt" ? Math.max(...rows.flatMap(row => [row.atIntake, row.queued])) : undefined }));
  }
}

async function run(label, args) {
  const home = mkdtempSync(path.join(tmpdir(), "runtime-drill-"));
  const env = {
    HOME: home, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
    NODE_PATH: process.env.NODE_PATH, CHROME_PATH: process.env.CHROME_PATH,
    TT_SERVER_STATE_DIR: path.join(home, "server"), TALKING_STICK_DATA_DIR: path.join(home, "rooms"),
    TALKING_STICK_DISABLE_SKILL_SYNC: "1", TALKING_STICK_DISABLE_SKILLER: "1", TT_DRILL_METRICS: "1",
  };
  const samples = [];
  console.log(label, "start", new Date().toISOString(), loadavg()[0]);
  try {
    const child = spawn(process.execPath, args, { cwd, env, timeout: (seconds + 240) * 1000,
      stdio: ["ignore", "pipe", "inherit"] });
    const result = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      console.log(label, line);
      if (line.startsWith('{"kind":')) samples.push(JSON.parse(line));
    });
    const code = await result;
    summarize(label, samples);
    if (code !== 0) process.exitCode = 1;
    console.log(label, "exit", code, new Date().toISOString(), loadavg()[0]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

for (let n = 1; n <= cycles; n++) {
  await Promise.all([
    run(n + "-orrery", ["--import", "tsx", "scripts/portal-load.mjs", "orrery", "--seconds=" + seconds]),
    run(n + "-recovery", ["--import", "tsx", "scripts/recovery-drill.mjs"]),
  ]);
  await Promise.all([
    run(n + "-lens", ["--import", "tsx", "scripts/portal-load.mjs", "lens", "--paired"]),
    run(n + "-interrupt", ["node_modules/vitest/vitest.mjs", "run", "--maxWorkers=1",
      "tests/g67-in-turn.test.ts", "tests/keeper-reattach.test.ts", "tests/keeper-outage-recovery.test.ts",
      "tests/g66-start-order.test.ts", "tests/g67-late-intake.test.ts"]),
  ]);
}
