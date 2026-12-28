// Always work on a private clone. Kill only its compiler child, before it emits.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { tmpdir, loadavg } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const source = fileURLToPath(new URL("../", import.meta.url));
const home = realpathSync(mkdtempSync(path.join(tmpdir(), "install-drill-")));
const cwd = path.join(home, "checkout");
const env = {
  HOME: home, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
  TALKING_STICK_DATA_DIR: path.join(home, "rooms"), TT_SERVER_STATE_DIR: path.join(home, "server"),
  TALKING_STICK_DISABLE_SKILL_SYNC: "1", TALKING_STICK_DISABLE_SKILLER: "1", npm_config_update_notifier: "false",
};
const run = (args, extra = {}) => spawnSync("npm", ["run", "build", ...args], {
  cwd, env: { ...env, ...extra }, timeout: 180000, encoding: "utf8",
});
function build(...args) {
  const r = run(args);
  assert.equal(r.status, 0, r.stderr || r.stdout);
}
function sample(stage) {
  const start = performance.now();
  const result = spawnSync(process.execPath, ["dist/cli.js", "--version"], { cwd, env, timeout: 15000, encoding: "utf8" });
  console.log(JSON.stringify({ kind: "install", stage, load: loadavg()[0], ms: Math.ceil(performance.now()-start), status: result.status }));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.trim(), stage + ": silent CLI exit");
  return realpathSync(path.join(cwd, "dist"));
}
try {
  execFileSync("git", ["clone", "-q", "--no-local", source, cwd], { env, timeout: 30000 });
  symlinkSync(realpathSync(path.join(source, "node_modules")), path.join(cwd, "node_modules"), "dir");
  build();
  const previous = sample("before");
  const hook = path.join(home, "abort.cjs");
  const proof = path.join(home, "hit");
  writeFileSync(hook, `
    if (require("node:path").basename(process.argv[1] || "") === "tsc" && process.argv.includes("tsconfig.build.json")) {
      require("node:fs").writeFileSync(${JSON.stringify(proof)}, "compiler");
      process.kill(process.pid, "SIGKILL");
    }
  `);
  const failed = run([], { NODE_OPTIONS: "--require " + JSON.stringify(hook) });
  assert.ok(existsSync(proof) && failed.status !== 0, "compiler interruption did not run");
  assert.equal(sample("after compiler kill"), previous);
  const marker = "// private-theme-version-two";
  appendFileSync(path.join(cwd, "themes/portal.js"), "\n" + marker + "\n");
  const marked = dir => readFileSync(path.resolve(dir, "../themes/portal.js"), "utf8").includes(marker);
  build();
  const current = sample("after upgrade");
  assert.notEqual(current, previous);
  assert.ok(marked(current) && !marked(previous), "theme is not pinned to the build");
  // Node has resolved the entry to the new build when this dependency
  // runs, but the CLI has not yet decided if it was invoked directly.
  const entry = path.join(current, "cli.js");
  const original = readFileSync(entry, "utf8");
  writeFileSync(path.join(current, "swap.cjs"), `
    require("node:child_process").execFileSync(process.execPath,
      ["scripts/build.cjs", "--rollback"], { timeout: 15000 });
  `);
  const offset = original.startsWith("#!") ? original.indexOf("\n") + 1 : 0;
  writeFileSync(entry, original.slice(0, offset) + 'import "./swap.cjs";\n' + original.slice(offset));
  assert.equal(sample("rollback during entry"), previous);
  writeFileSync(entry, original);
  build("--", "--rollback");
  assert.equal(sample("forward again"), current);
  build("--", "--rollback");
  assert.equal(sample("rollback"), previous);
  assert.ok(!marked(previous));
} finally {
  rmSync(home, { recursive: true, force: true });
}
