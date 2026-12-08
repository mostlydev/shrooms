import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import { readBuildInfo } from "../src/build-info.js";
import { updateCheckoutFixture } from "./fixtures/update-checkout.js";
import {
  buildCandidate, candidateCommit, candidateDir, checkForUpdate, discardCandidate, installCandidate, isPlainCheckout,
  systemCommand, UpdateFailed, UpdateRefused, withoutGitRedirects, type CommandRunner, type UpdatePlan
} from "../src/checkout-update.js";

const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const fixture = () => updateCheckoutFixture(cleanup);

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
    commits: 2, subjects: ["Third", "Second"], lock_changed: true, from_version: "1.0.0", to_version: "1.0.1" } });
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
  // The build that was undone is gone: it is not offered as built and waiting.
  expect(candidateCommit(f.root)).toBeNull();
  expect(fs.existsSync(candidateDir(f.root))).toBe(false);
});

test("git is asked about this checkout only, whatever repository the environment points at", async () => {
  const f = updateCheckoutFixture(cleanup);
  const other = updateCheckoutFixture(cleanup);
  const from = f.head();
  const to = f.publish("Second", () => f.pack("1.0.1"));
  const names = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
  const saved = names.map(name => [name, process.env[name]] as const);
  // As when the portal is started from a git hook or a tool that exports its own repository.
  process.env.GIT_DIR = path.join(other.root, ".git");
  process.env.GIT_WORK_TREE = other.root;
  process.env.GIT_INDEX_FILE = path.join(other.root, ".git", "index");
  process.env.GIT_COMMON_DIR = path.join(other.root, ".git");
  process.env.GIT_OBJECT_DIRECTORY = path.join(other.root, ".git", "objects");
  process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = path.join(other.root, ".git", "objects");
  try {
    expect(withoutGitRedirects()).not.toHaveProperty("GIT_DIR");
    const found = await checkForUpdate(f.root);
    expect(found).toMatchObject({ kind: "available", plan: { from, to } });
    if (found.kind !== "available") throw new Error("expected an update");
    await buildCandidate(f.root, found.plan, process.execPath);
    // The candidate's stamp names the commit that was built, not the other repository's.
    expect(candidateCommit(f.root)).toBe(to);
    const undo = await installCandidate(f.root, found.plan);
    expect(readBuildInfo(f.root).commit).toBe(to);
    await undo();
  } finally {
    for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
  expect(f.head()).toBe(from);
  // The other repository was never moved, fetched into or written to.
  expect(other.head()).not.toBe(to);
  expect(other.git(other.root, "status", "--porcelain")).toBe("");
  expect(fs.existsSync(path.join(other.root, ".git", "rooms-update"))).toBe(false);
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
