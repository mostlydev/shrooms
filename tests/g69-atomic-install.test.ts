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

test("a path written down for later names the current build, not the one that wrote it", () => {
  const build = path.join("/repo", ".builds", "1.0.0-abc");
  expect(installRoot(build)).toBe("/repo");
  expect(installedPath(path.join(build, "dist", "cli.js"), build)).toBe(path.join("/repo", "dist", "cli.js"));
  expect(installRoot("/repo")).toBe("/repo");
  expect(installedPath("/repo/dist/cli.js", "/repo")).toBe("/repo/dist/cli.js");
  expect(installedPath("/elsewhere/tt", build)).toBe("/elsewhere/tt");
});

test.skipIf(process.platform === "win32")("an update from the portal adds a build and undoes it by moving the link back", async () => {
  const f = updateCheckoutFixture(cleanup);
  // The fixture's own build script makes a folder; give the checkout the versioned layout.
  fs.mkdirSync(path.join(f.root, ".builds", "first"), { recursive: true });
  fs.renameSync(path.join(f.root, "dist"), path.join(f.root, ".builds", "first", "dist"));
  fs.symlinkSync(path.join(".builds", "first", "dist"), path.join(f.root, "dist"), "dir");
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
  await undo();
  expect(version()).toBe("1.0.0");
  expect(f.head()).toBe(check.plan.from);
});
