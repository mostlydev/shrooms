import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { buildCandidate, checkForUpdate, installCandidate } from "../src/checkout-update.js";
import { readBuildInfo } from "../src/build-info.js";
import { holdRunningBuild, installedPath, installRoot } from "../src/installed-build.js";
import { updateCheckoutFixture } from "./fixtures/update-checkout.js";

const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// Stands in for the compiler: writes a cli.js that prints the source's text, slowly and in two steps like a real one.
const TSC = `
const fs = require("node:fs"), path = require("node:path");
const out = process.argv[process.argv.indexOf("--outDir") + 1];
const source = fs.readFileSync("src.txt", "utf8").trim();
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "part.js"), "exports.text = " + JSON.stringify(source) + ";");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.SLOW_MS || 0));
if (source === "does not compile") process.exit(2);
fs.writeFileSync(path.join(out, "cli.js"), source === "does not start" ? "process.exit(3)" :
  "const fs = require('node:fs'), path = require('node:path');" +
  "const theme = () => fs.readFileSync(path.join(__dirname, '..', 'themes', 'theme.txt'), 'utf8');" +
  "if (process.argv[2] === 'stay') { console.log('up'); process.stdin.once('data', () => { console.log(require('./part.js').text + ' ' + theme()); process.exit(); }); }" +
  "else console.log(require('./part.js').text + ' ' + theme());");
`;

function checkout(options: { git?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g69-")));
  cleanup.push(root);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write("package.json", JSON.stringify({ version: "1.0.0" }));
  write("node_modules/typescript/package.json", JSON.stringify({ name: "typescript" }));
  write("node_modules/typescript/bin/tsc", TSC);
  for (const script of ["build.cjs", "stamp-build.cjs"]) write(`scripts/${script}`, fs.readFileSync(path.resolve("scripts", script), "utf8"));
  if (options.git !== false) execFileSync("git", ["init", "-q"], { cwd: root });
  const source = (text: string) => { write("src.txt", text); write("themes/theme.txt", `theme-${text}`); };
  const env = { ...process.env, npm_command: "run-script", GIT_CEILING_DIRECTORIES: path.dirname(root) };
  const script = path.join(root, "scripts", "build.cjs");
  const build = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: root, env, encoding: "utf8" });
  const cli = path.join(root, "dist", "cli.js");
  const run = () => spawnSync(process.execPath, [cli], { encoding: "utf8" }).stdout.trim();
  const ids = () => fs.readdirSync(path.join(root, ".builds")).filter(name => /^\d/.test(name));
  source("one");
  return { root, source, build, run, ids, cli, script, env, linked: () => fs.lstatSync(path.join(root, "dist")).isSymbolicLink() };
}

describe.skipIf(process.platform === "win32")("building a checkout", () => {
  test("the command keeps working through every moment of repeated builds", async () => {
    const c = checkout();
    expect(c.build().status).toBe(0);
    let building = true;
    const builds = (async () => {
      for (let i = 0; i < 6; i++) {
        c.source(`round-${i}`);
        const child = spawn(process.execPath, [c.script], { cwd: c.root, env: { ...c.env, SLOW_MS: "80" }, stdio: "ignore" });
        expect(await new Promise(resolve => child.once("close", resolve))).toBe(0);
      }
      building = false;
    })();
    let checks = 0;
    while (building) {
      // Read both files through the link as well: far more samples than starting a process each time.
      for (let i = 0; i < 200; i++) { expect(fs.existsSync(c.cli)).toBe(true); checks++; }
      const [, text, theme] = /^(\S+) theme-(\S+)$/.exec(c.run())!;
      expect(theme).toBe(text);
      await new Promise(resolve => setImmediate(resolve));
    }
    await builds;
    expect(checks).toBeGreaterThan(200);
    expect(c.run()).toBe("round-5 theme-round-5");
  });

  test("a build that fails, does not start or is killed leaves the current one in place", async () => {
    const c = checkout();
    c.build();
    for (const text of ["does not compile", "does not start"]) {
      c.source(text);
      expect(c.build().status).not.toBe(0);
      expect(c.run()).toBe("one theme-one");
    }
    c.source("two");
    const child = spawn(process.execPath, [c.script], { cwd: c.root, env: { ...c.env, SLOW_MS: "1500" }, stdio: "ignore" });
    await expect.poll(() => fs.readdirSync(path.join(c.root, ".builds")).some(name => name.startsWith(".partial-")), { timeout: 10_000 }).toBe(true);
    child.kill("SIGKILL");
    await new Promise(resolve => child.once("close", resolve));
    expect(c.run()).toBe("one theme-one");
    expect(c.ids()).toHaveLength(1);
    expect(c.build().status).toBe(0);
    expect(c.run()).toBe("two theme-two");
    expect(fs.readdirSync(path.join(c.root, ".builds")).filter(name => name.startsWith("."))).toEqual([]);
  });

  test("a running process keeps its own code and themes, and going back restores the earlier build", async () => {
    const c = checkout();
    c.build();
    const running = spawn(process.execPath, [c.cli, "stay"], { stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    running.stdout.on("data", chunk => { output += chunk; });
    await expect.poll(() => output).toContain("up");
    c.source("two");
    c.build();
    expect(c.run()).toBe("two theme-two");
    running.stdin.write("now\n");
    await new Promise(resolve => running.once("close", resolve));
    expect(output).toContain("one theme-one");

    expect(c.build("--rollback").status).toBe(0);
    expect(c.run()).toBe("one theme-one");
    expect(c.build("--rollback").status).toBe(0);
    expect(c.run()).toBe("two theme-two");
    const refused = c.build("--rollback", "../../etc");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("(current)");
    expect(c.run()).toBe("two theme-two");
  });

  test("a plain dist folder becomes a link on the first build, and only a build command does that", () => {
    const c = checkout();
    expect(c.build("--prepare").status).toBe(0);
    expect(c.linked()).toBe(false);
    expect(c.run()).toBe("one theme-one");
    c.source("two");
    c.build();
    expect(c.linked()).toBe(true);
    c.source("three");
    c.build("--prepare");
    expect(c.linked()).toBe(true);
    expect(c.run()).toBe("three theme-three");
    expect(fs.readdirSync(c.root).filter(name => name.startsWith(".dist") || name.startsWith("dist."))).toEqual([]);
    // npm leaves links out of a package.
    spawnSync(process.execPath, [c.script, "--prepare"], { cwd: c.root, env: { ...c.env, npm_command: "pack" } });
    expect(c.linked()).toBe(false);
    expect(c.run()).toBe("three theme-three");
  });

  test("a first conversion killed between its two renames is put back by a rollback or the next build", () => {
    for (const recoverWith of ["--rollback", "build"]) {
      const c = checkout();
      c.build("--prepare");
      c.source("two");
      // Dies right after the folder is moved aside.
      const killer = path.join(c.root, "kill.cjs");
      fs.writeFileSync(killer, `const fs = require("node:fs"); const rename = fs.renameSync;
        fs.renameSync = (from, to) => { rename(from, to); if (String(to).endsWith(".old")) process.kill(process.pid, "SIGKILL"); };`);
      expect(spawnSync(process.execPath, ["--require", killer, c.script], { cwd: c.root, env: c.env }).signal).toBe("SIGKILL");
      expect(fs.existsSync(c.cli)).toBe(false);
      if (recoverWith === "build") c.source("does not compile");
      const recovered = c.build(...(recoverWith === "build" ? [] : ["--rollback"]));
      expect(recovered.status === 0).toBe(recoverWith === "--rollback");
      expect(spawnSync(process.execPath, [c.cli], { encoding: "utf8" }).stdout).toMatch(/^one /);
      expect(fs.readdirSync(c.root).filter(name => name.startsWith(".dist") || name.startsWith("dist."))).toEqual([]);
      c.source("three");
      expect(c.build().status).toBe(0);
      expect(c.run()).toBe("three theme-three");
    }
  });

  test("with two copies left behind, nothing is guessed", () => {
    const c = checkout();
    c.build("--prepare");
    fs.cpSync(path.join(c.root, "dist"), path.join(c.root, ".dist-999999998.old"), { recursive: true });
    fs.renameSync(path.join(c.root, "dist"), path.join(c.root, ".dist-999999999.old"));
    const refused = c.build("--rollback");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(".dist-999999998.old, .dist-999999999.old");
    expect(fs.readdirSync(c.root).filter(name => name.endsWith(".old"))).toHaveLength(2);
  });

  test("a build whose files change under it is not used", async () => {
    const c = checkout();
    c.build();
    c.source("two");
    const child = spawn(process.execPath, [c.script], { cwd: c.root, env: { ...c.env, SLOW_MS: "1000" }, stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", chunk => { errors += chunk; });
    await expect.poll(() => fs.readdirSync(path.join(c.root, ".builds")).some(name =>
      fs.existsSync(path.join(c.root, ".builds", name, "dist", "part.js")) && name.startsWith(".partial-")), { timeout: 10_000 }).toBe(true);
    fs.writeFileSync(path.join(c.root, "themes", "theme.txt"), "theme-edited-meanwhile");
    expect(await new Promise(resolve => child.once("close", resolve))).toBe(1);
    expect(errors).toContain("changed during the build");
    expect(c.run()).toBe("one theme-one");
  });

  test("sources without a repository build a plain folder, and a failed build keeps it", () => {
    const c = checkout({ git: false });
    expect(c.build().status).toBe(0);
    expect(c.linked()).toBe(false);
    c.source("does not compile");
    expect(c.build().status).not.toBe(0);
    expect(spawnSync(process.execPath, [c.cli], { encoding: "utf8" }).stdout).toContain("one ");
  });

  test("old builds are cleaned up, except the previous one and any a live process still runs", async () => {
    const c = checkout();
    c.build();
    const first = c.ids()[0]!;
    holdRunningBuild(path.join(c.root, ".builds", first), 0);
    await expect.poll(() => fs.existsSync(path.join(c.root, ".builds", first, "in-use", String(process.pid)))).toBe(true);
    for (let i = 0; i < 12; i++) { c.source(`n${i}`); c.build(); }
    expect(c.ids()).toHaveLength(11);
    expect(c.ids()).toContain(first);
    // A pid left by a process that is gone holds nothing.
    const held = path.join(c.root, ".builds", first, "in-use");
    fs.renameSync(path.join(held, String(process.pid)), path.join(held, "999999999"));
    c.build();
    expect(c.ids()).toHaveLength(10);
    expect(c.ids()).not.toContain(first);
  });
});

// Needs `npm run build`, like the other tests that run the real command.
test.skipIf(process.platform === "win32")("the real command still runs when the current build changes as it starts", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g69-swap-")));
  cleanup.push(root);
  for (const id of ["a", "b"]) {
    fs.cpSync(fs.realpathSync("dist"), path.join(root, ".builds", id, "dist"), { recursive: true });
    fs.copyFileSync("package.json", path.join(root, ".builds", id, "package.json"));
  }
  fs.symlinkSync(fs.realpathSync("node_modules"), path.join(root, "node_modules"), "dir");
  fs.symlinkSync(path.join(".builds", "a", "dist"), path.join(root, "dist"), "dir");
  // Node has loaded build a by the time the command looks up its own path; the switch lands right there.
  const swap = path.join(root, "swap.cjs");
  fs.writeFileSync(swap, `const fs = require("node:fs"); const real = fs.realpathSync; let done = false;
    fs.realpathSync = Object.assign((file, ...rest) => {
      if (!done && file === process.argv[1] && new Error().stack.includes("isDirectExecution")) {
        done = true;
        fs.symlinkSync(".builds/b/dist", ${JSON.stringify(path.join(root, "next"))}, "dir");
        fs.renameSync(${JSON.stringify(path.join(root, "next"))}, ${JSON.stringify(path.join(root, "dist"))});
      }
      return real(file, ...rest);
    }, real);`);
  const result = spawnSync(process.execPath, ["--require", swap, path.join(root, "dist", "cli.js"), "--version"], { encoding: "utf8",
    env: { ...process.env, HOME: root, TALKING_STICK_DATA_DIR: path.join(root, "data") } });
  expect(fs.readlinkSync(path.join(root, "dist"))).toBe(".builds/b/dist");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain(JSON.parse(fs.readFileSync("package.json", "utf8")).version);
});

test("a path written down for later names the current build, not the one that wrote it", () => {
  const build = path.join("/repo", ".builds", "1.0.0-abc");
  expect(installRoot(build)).toBe("/repo");
  expect(installedPath(path.join(build, "dist", "cli.js"))).toBe(path.join("/repo", "dist", "cli.js"));
  expect(installRoot("/repo")).toBe("/repo");
  expect(installedPath("/repo/dist/cli.js")).toBe("/repo/dist/cli.js");
  expect(installedPath("/elsewhere/tt")).toBe("/elsewhere/tt");
});

test.skipIf(process.platform === "win32")("an update from the portal adds a build and undoes it by moving the link back", async () => {
  const f = updateCheckoutFixture(cleanup);
  // The fixture's own build script makes a folder; give the checkout the versioned layout.
  fs.mkdirSync(path.join(f.root, ".builds", "first"), { recursive: true });
  fs.renameSync(path.join(f.root, "dist"), path.join(f.root, ".builds", "first", "dist"));
  fs.symlinkSync(path.join(".builds", "first", "dist"), path.join(f.root, "dist"), "dir");
  const previous = path.join(f.root, ".builds", "previous");
  fs.symlinkSync("older", previous, "dir");
  const to = f.publish("Second", () => f.pack("1.0.1"));
  const check = await checkForUpdate(f.root);
  if (check.kind !== "available") throw new Error("expected an update");
  await buildCandidate(f.root, check.plan, process.execPath);
  const undo = await installCandidate(f.root, check.plan);
  const version = () => execFileSync(process.execPath, [path.join(f.root, "dist", "cli.js")], { encoding: "utf8" }).trim();
  expect(version()).toBe("1.0.1");
  expect(readBuildInfo(f.root).commit).toBe(to);
  expect(fs.lstatSync(path.join(f.root, "dist")).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(f.root, ".builds", "first", "dist", "cli.js"))).toBe(true);
  expect(fs.readlinkSync(previous)).toBe("first");
  await undo();
  expect(fs.readlinkSync(previous)).toBe("older");
  expect(version()).toBe("1.0.0");
  expect(f.head()).toBe(check.plan.from);
});
