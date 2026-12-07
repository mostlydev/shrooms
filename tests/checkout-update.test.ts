import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import { readBuildInfo } from "../src/build-info.js";
import {
  buildCandidate, candidateCommit, candidateDir, checkForUpdate, discardCandidate, installCandidate, isPlainCheckout,
  systemCommand, UpdateFailed, UpdateRefused, type CommandRunner, type UpdatePlan
} from "../src/checkout-update.js";

const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const BUILD = `
const fs = require("node:fs");
const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
if (fs.existsSync("break-build")) { console.error("error TS1005: the fixture build is broken"); process.exit(2); }
fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist");
fs.writeFileSync("dist/cli.js", fs.existsSync("break-start") ? "process.exit(3);" : "console.log(" + JSON.stringify(version) + ");");
`;

/** A small package with a remote: the shape of a development checkout, built by a script instead of a compiler. */
function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-checkout-update-")));
  cleanup.push(base);
  const git = (cwd: string, ...args: string[]) => execFileSync("git",
    ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "init.defaultBranch=master", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const remote = path.join(base, "remote.git");
  const source = path.join(base, "source");
  fs.mkdirSync(remote);
  git(remote, "init", "-q", "--bare");
  fs.mkdirSync(path.join(source, "scripts"), { recursive: true });
  fs.copyFileSync(path.resolve("scripts/stamp-build.cjs"), path.join(source, "scripts", "stamp-build.cjs"));
  fs.writeFileSync(path.join(source, "scripts", "build.cjs"), BUILD);
  fs.writeFileSync(path.join(source, ".gitignore"), "dist\nnode_modules\n");
  const pack = (version: string) => fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({
    name: "fixture", version, scripts: { build: "node scripts/build.cjs && node scripts/stamp-build.cjs" } }));
  pack("1.0.0");
  fs.writeFileSync(path.join(source, "package-lock.json"), JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: {} }));
  git(source, "init", "-q");
  git(source, "add", "-A");
  git(source, "commit", "-q", "-m", "First");
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "-q", "-u", "origin", "master");
  const root = path.join(base, "checkout");
  git(base, "clone", "-q", remote, root);
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "node_modules", "marker"), "old");
  execFileSync("npm", ["run", "build", "--silent"], { cwd: root, stdio: "ignore" });
  /** Publishes one more commit on the remote's main branch. */
  const publish = (subject: string, change: () => void) => {
    change();
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", subject);
    git(source, "push", "-q", "origin", "master");
    return git(source, "rev-parse", "HEAD");
  };
  return { base, root, source, git, pack, publish, head: () => git(root, "rev-parse", "HEAD") };
}

const available = async (root: string): Promise<UpdatePlan> => {
  const check = await checkForUpdate(root);
  if (check.kind !== "available") throw new Error(`expected an update, got ${check.kind}`);
  return check.plan;
};

test("a checkout on the main branch learns what is new after a fetch, and nothing moves", async () => {
  const f = fixture();
  expect(isPlainCheckout(f.root)).toBe(true);
  const first = f.head();
  expect(await checkForUpdate(f.root)).toEqual({ kind: "up_to_date", head: first, branch: "master" });
  f.publish("Second", () => f.pack("1.0.1"));
  const to = f.publish("Third", () => fs.writeFileSync(path.join(f.source, "note.txt"), "x"));
  // Without a fetch the checkout still believes it is current.
  expect((await checkForUpdate(f.root, systemCommand, { fetch: false })).kind).toBe("up_to_date");
  expect(await checkForUpdate(f.root)).toEqual({ kind: "available", plan: { from: first, to, branch: "master", upstream: "origin/master",
    commits: 2, subjects: ["Third", "Second"], lock_changed: true } });
  expect(f.head()).toBe(first);
  expect(readBuildInfo(f.root).commit).toBe(first);
});

test("anything but a clean main-branch checkout that can fast-forward is refused with the reason", async () => {
  const f = fixture();
  f.publish("Second", () => f.pack("1.0.1"));
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "left alone");
  expect((await checkForUpdate(f.root)).kind).toBe("available");

  fs.writeFileSync(path.join(f.root, ".gitignore"), "dist\nnode_modules\nmore\n");
  await expect(checkForUpdate(f.root)).rejects.toThrow(/uncommitted changes in \.gitignore\. Commit or discard them/);
  f.git(f.root, "checkout", "-q", "--", ".gitignore");

  f.git(f.root, "checkout", "-q", "-b", "feature", "--track", "origin/master");
  // A branch that follows the main branch is still the main branch's history; one that follows nothing is not.
  f.git(f.root, "branch", "-q", "--unset-upstream");
  await expect(checkForUpdate(f.root)).rejects.toThrow(/feature follows no remote branch/);
  f.git(f.root, "checkout", "-q", "--detach");
  await expect(checkForUpdate(f.root)).rejects.toThrow(/not on a branch/);
  f.git(f.root, "checkout", "-q", "master");

  f.git(f.root, "commit", "-q", "--allow-empty", "-m", "Local only");
  await expect(checkForUpdate(f.root)).rejects.toThrow(/has commits that origin\/master does not/);
  await expect(checkForUpdate(f.root)).rejects.toBeInstanceOf(UpdateRefused);
  f.git(f.root, "reset", "-q", "--hard", "HEAD~1");

  f.git(f.source, "push", "-q", "origin", "master:side");
  f.git(f.root, "fetch", "-q");
  f.git(f.root, "checkout", "-q", "-b", "side", "--track", "origin/side");
  await expect(checkForUpdate(f.root)).rejects.toThrow(/on side, not the main branch/);

  const plain = path.join(f.base, "plain");
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, "package.json"), "{}");
  expect(isPlainCheckout(plain)).toBe(false);
  await expect(checkForUpdate(plain)).rejects.toThrow(/not a git checkout/);
});

test("the new commit is built apart from the running build, then moved in, and can be put back", async () => {
  const f = fixture();
  const from = f.head();
  const to = f.publish("Second", () => f.pack("1.0.1"));
  const plan = await available(f.root);
  expect(plan.lock_changed).toBe(true);
  // Dependencies changed: the fixture has none to install, so a clean install leaves an empty folder of its own.
  const output: string[] = [];
  await buildCandidate(f.root, plan, process.execPath, systemCommand, text => output.push(text));
  expect(output.join("")).toContain("$ npm ci");
  expect(output.join("")).toContain("$ npm run build");
  expect(candidateCommit(f.root)).toBe(to);
  // Nothing live has changed yet, and git sees nothing new in the checkout.
  expect(f.head()).toBe(from);
  expect(readBuildInfo(f.root)).toMatchObject({ commit: from, version: "1.0.0" });
  expect(f.git(f.root, "status", "--porcelain")).toBe("");
  fs.mkdirSync(path.join(candidateDir(f.root), "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(candidateDir(f.root), "node_modules", "marker"), "new");

  const undo = await installCandidate(f.root, plan);
  expect(f.head()).toBe(to);
  expect(readBuildInfo(f.root)).toMatchObject({ commit: to, version: "1.0.1", label: `1.0.1 · ${to.slice(0, 7)}` });
  expect(execFileSync(process.execPath, [path.join(f.root, "dist", "cli.js")], { encoding: "utf8" }).trim()).toBe("1.0.1");
  expect(fs.readFileSync(path.join(f.root, "node_modules", "marker"), "utf8")).toBe("new");
  expect(f.git(f.root, "status", "--porcelain")).toBe("");

  await undo();
  expect(f.head()).toBe(from);
  expect(readBuildInfo(f.root)).toMatchObject({ commit: from, version: "1.0.0" });
  expect(fs.readFileSync(path.join(f.root, "node_modules", "marker"), "utf8")).toBe("old");
  expect(f.git(f.root, "status", "--porcelain")).toBe("");
});

test("unchanged dependencies are shared with the build and left where they are", async () => {
  const f = fixture();
  const to = f.publish("Second", () => fs.writeFileSync(path.join(f.source, "note.txt"), "x"));
  const plan = await available(f.root);
  expect(plan.lock_changed).toBe(false);
  const output: string[] = [];
  await buildCandidate(f.root, plan, process.execPath, systemCommand, text => output.push(text));
  expect(output.join("")).not.toContain("npm ci");
  await installCandidate(f.root, plan);
  expect(readBuildInfo(f.root).commit).toBe(to);
  expect(fs.readFileSync(path.join(f.root, "node_modules", "marker"), "utf8")).toBe("old");
  expect(fs.lstatSync(path.join(f.root, "node_modules")).isSymbolicLink()).toBe(false);
});

test("a build that fails or does not start reports why and leaves the running build untouched", async () => {
  const f = fixture();
  const from = f.head();
  f.publish("Broken", () => fs.writeFileSync(path.join(f.source, "break-build"), ""));
  const broken = await available(f.root);
  const failure = await buildCandidate(f.root, broken, process.execPath).then(() => null, error => error as UpdateFailed);
  expect(failure).toBeInstanceOf(UpdateFailed);
  expect(failure!.message).toBe("npm run build failed.");
  expect(failure!.output).toContain("error TS1005: the fixture build is broken");
  expect(candidateCommit(f.root)).toBeNull();

  f.publish("Builds, will not start", () => { fs.rmSync(path.join(f.source, "break-build")); fs.writeFileSync(path.join(f.source, "break-start"), ""); });
  const dead = await available(f.root);
  await expect(buildCandidate(f.root, dead, process.execPath)).rejects.toThrow(/does not start/);

  expect(f.head()).toBe(from);
  expect(readBuildInfo(f.root).commit).toBe(from);
  expect(execFileSync(process.execPath, [path.join(f.root, "dist", "cli.js")], { encoding: "utf8" }).trim()).toBe("1.0.0");
  // A build that was never finished cannot be installed.
  await expect(installCandidate(f.root, dead)).rejects.toThrow(/not the one that was shown/);
  expect(f.head()).toBe(from);
});

test("a prepared build is installed only onto the checkout it was prepared for", async () => {
  const f = fixture();
  const from = f.head();
  f.publish("Second", () => fs.writeFileSync(path.join(f.source, "note.txt"), "x"));
  const plan = await available(f.root);
  await buildCandidate(f.root, plan, process.execPath);

  fs.writeFileSync(path.join(f.root, ".gitignore"), "dist\nnode_modules\nmore\n");
  await expect(installCandidate(f.root, plan)).rejects.toThrow(/uncommitted changes now/);
  f.git(f.root, "checkout", "-q", "--", ".gitignore");

  // Another commit arrives and is pulled by hand: the prepared build is for a checkout that no longer exists.
  const later = f.publish("Third", () => fs.writeFileSync(path.join(f.source, "note.txt"), "y"));
  f.git(f.root, "pull", "-q", "--ff-only");
  await expect(installCandidate(f.root, plan)).rejects.toThrow(/checkout moved since this update was prepared/);
  await expect(installCandidate(f.root, { ...plan, from: later, to: "f".repeat(40) })).rejects.toThrow(/not the one that was shown/);
  expect(f.head()).toBe(later);
  expect(readBuildInfo(f.root).commit).toBe(from);

  discardCandidate(f.root);
  expect(candidateCommit(f.root)).toBeNull();
});

test("a build moved in half-way is moved back out", async () => {
  const f = fixture();
  const from = f.head();
  f.publish("Second", () => fs.writeFileSync(path.join(f.source, "note.txt"), "x"));
  const plan = await available(f.root);
  await buildCandidate(f.root, plan, process.execPath);
  // The candidate's build vanishes between the check and the move: the old build must end up back in place.
  const run: CommandRunner = async (program, args, options) => {
    const result = await systemCommand(program, args, options);
    if (args.includes("merge")) fs.rmSync(path.join(candidateDir(f.root), "dist"), { recursive: true, force: true });
    return result;
  };
  await expect(installCandidate(f.root, plan, run)).rejects.toThrow(/could not be moved into place/);
  expect(f.head()).toBe(from);
  expect(readBuildInfo(f.root).commit).toBe(from);
  expect(execFileSync(process.execPath, [path.join(f.root, "dist", "cli.js")], { encoding: "utf8" }).trim()).toBe("1.0.0");
});

test("a command that cannot start or runs too long fails instead of hanging", async () => {
  const cwd = os.tmpdir();
  expect((await systemCommand("/nonexistent/program", [], { cwd, timeoutMs: 1000 })).code).toBe(127);
  const slow = await systemCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd, timeoutMs: 200 });
  expect(slow.code).toBe(124);
  expect(slow.output).toMatch(/was stopped after/);
});
