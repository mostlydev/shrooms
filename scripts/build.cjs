#!/usr/bin/env node
// Builds dist/ without ever taking the running one away.
//
// In a checkout, each build goes to a folder of its own, .builds/<id>, together
// with the themes it was built with, and `dist` is a link to the current one.
// The link moves only once the new build has started, in one rename. Commands
// that are already running keep their own build, and going back is moving the
// link again: npm run build -- --rollback [id].
//
// Anywhere else (a package being packed or installed, an exported source tree,
// Windows) dist stays a plain folder, replaced only once the new one is complete.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const dist = path.join(root, "dist");
const builds = path.join(root, ".builds");
/** Finished builds kept besides the current one, the previous one and any still running. */
const KEPT = 10;

const args = process.argv.slice(2);
const rollback = args.indexOf("--rollback");

const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const linked = () => lstat(dist)?.isSymbolicLink() === true;
const fail = (message) => { console.error(message); process.exit(1); };
const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true });

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** The id of the build a link names, or null. */
function linkedId(file) {
  try {
    const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
    const dir = path.basename(target) === "dist" ? path.dirname(target) : target;
    return path.dirname(dir) === builds ? path.basename(dir) : null;
  } catch {
    return null;
  }
}

/** Points a link somewhere else in one step: there is no moment without it. */
function pointLink(link, target) {
  const next = `${link}.${process.pid}.next`;
  fs.rmSync(next, { force: true });
  fs.symlinkSync(target, next, "dir");
  fs.renameSync(next, link);
}

/** A build from before the server rename stays runnable: a launchd job can still name it. */
function setAside(from) {
  if (lstat(from)?.isSymbolicLink()) return fs.unlinkSync(from);
  const registry = path.join(from, "cli", "registry.js");
  const preserved = path.join(root, ".dist-before-server");
  if (fs.existsSync(registry) && !fs.existsSync(preserved) && /name:\s*"supervisor"/.test(fs.readFileSync(registry, "utf8"))) {
    fs.renameSync(from, preserved);
  } else {
    remove(from);
  }
}

/**
 * Replacing a folder takes two renames, and a kill between them leaves no dist.
 * The folder moved aside is then the last working build, so it goes back first.
 * Returns whether it did. What other interrupted runs left is cleaned up.
 */
function recover() {
  const leftovers = fs.readdirSync(root).map((name) => /^(?:\.dist-(\d+)\.(old|next)|dist\.(\d+)\.next)$/.exec(name))
    .filter((match) => match && !alive(Number(match[1] ?? match[3])));
  const aside = leftovers.filter((match) => match[2] === "old").map((match) => match[0]);
  const missing = !lstat(dist);
  if (missing && aside.length > 1) {
    fail(`dist is missing, and more than one earlier copy was left behind: ${aside.join(", ")}. Rename the one to use to dist.`);
  }
  if (missing && aside.length) fs.renameSync(path.join(root, aside[0]), dist);
  for (const [name] of leftovers) {
    if (name.endsWith(".old")) { if (lstat(path.join(root, name))) setAside(path.join(root, name)); }
    else remove(path.join(root, name));
  }
  return missing && aside.length === 1;
}

function useBuild(id) {
  const current = linkedId(dist);
  if (current && current !== id) pointLink(path.join(builds, "previous"), current);
  const target = path.join(".builds", id, "dist");
  if (linked() || !lstat(dist)) return pointLink(dist, target);
  // Once per checkout: a folder cannot be replaced by a link in one step, so it is moved aside right before.
  const next = `${dist}.${process.pid}.next`;
  const aside = path.join(root, `.dist-${process.pid}.old`);
  fs.symlinkSync(target, next, "dir");
  fs.renameSync(dist, aside);
  try { fs.renameSync(next, dist); } catch (error) { fs.renameSync(aside, dist); throw error; }
  setAside(aside);
}

function builtAt(id) {
  try { return fs.statSync(path.join(builds, id, "dist", "build.json")).mtimeMs; } catch { return 0; }
}

function finishedBuilds() {
  return fs.readdirSync(builds, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => ({ id: entry.name, at: builtAt(entry.name) }))
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
}

/** Whether a process still runs from this build; each long-lived one leaves its pid there. */
function inUse(id) {
  try {
    return fs.readdirSync(path.join(builds, id, "in-use")).some((pid) => /^\d+$/.test(pid) && alive(Number(pid)));
  } catch {
    return false;
  }
}

function prune() {
  const keep = new Set([linkedId(dist), linkedId(path.join(builds, "previous"))]);
  for (const { id } of finishedBuilds().slice(KEPT)) if (!keep.has(id) && !inUse(id)) remove(path.join(builds, id));
  // What an interrupted build left behind.
  for (const name of fs.readdirSync(builds)) {
    const partial = /^\.partial-(\d+)$/.exec(name);
    if (partial && !alive(Number(partial[1]))) remove(path.join(builds, name));
  }
}

/** The files a build is made from. Two readings that differ mean something changed in between. */
function sources() {
  const found = [];
  const visit = (file) => {
    const stat = lstat(file);
    if (!stat) return;
    if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name));
    else found.push(`${file}:${stat.size}:${stat.mtimeMs}`);
  };
  for (const name of ["src", "themes", "package.json", "tsconfig.json", "tsconfig.build.json"]) visit(path.join(root, name));
  return found.join("\n");
}

function compile(outDir) {
  const run = (...argv) => {
    const result = spawnSync(process.execPath, argv, { cwd: root, stdio: "inherit" });
    if (result.status !== 0) { process.exitCode = result.status || 1; return false; }
    return true;
  };
  if (!run(require.resolve("typescript/bin/tsc", { paths: [root] }), "-p", "tsconfig.build.json", "--outDir", outDir)) return false;
  // Windows shells have no chmod, and the mode bit is meaningless there.
  fs.chmodSync(path.join(outDir, "cli.js"), 0o755);
  return run(path.join(__dirname, "stamp-build.cjs"), outDir);
}

function buildVersioned() {
  fs.mkdirSync(builds, { recursive: true });
  const partial = path.join(builds, `.partial-${process.pid}`);
  remove(partial);
  let id;
  try {
    fs.mkdirSync(partial);
    const before = sources();
    if (!compile(path.join(partial, "dist"))) return;
    // What the build reads beside itself at run time, so one version is one version.
    fs.cpSync(path.join(root, "themes"), path.join(partial, "themes"), { recursive: true });
    fs.copyFileSync(path.join(root, "package.json"), path.join(partial, "package.json"));
    if (sources() !== before) {
      console.error("Source or theme files changed during the build, so it could mix two versions. The current build stays in place. Run the build again.");
      process.exitCode = 1;
      return;
    }
    const smoke = spawnSync(process.execPath, [path.join(partial, "dist", "cli.js"), "--version"], { cwd: root, encoding: "utf8", timeout: 60_000 });
    if (smoke.status !== 0) {
      console.error(`The new build does not start, so the current one stays in place.\n${smoke.stderr || smoke.error?.message || ""}`.trim());
      process.exitCode = 1;
      return;
    }
    const stamp = JSON.parse(fs.readFileSync(path.join(partial, "dist", "build.json"), "utf8"));
    id = [stamp.version, stamp.commit ? stamp.commit.slice(0, 7) : "nocommit", Date.now().toString(36), process.pid].join("-");
    fs.renameSync(partial, path.join(builds, id));
  } finally {
    remove(partial);
  }
  useBuild(id);
  prune();
}

function buildFolder() {
  const next = path.join(root, `.dist-${process.pid}.next`);
  const old = path.join(root, `.dist-${process.pid}.old`);
  try {
    if (!compile(next)) return;
    if (lstat(dist)) fs.renameSync(dist, old);
    fs.renameSync(next, dist);
    if (lstat(old)) setAside(old);
  } finally {
    remove(next);
  }
}

function goBack(id, restored) {
  if (restored && !id) return console.log("An interrupted build had left no dist. The build from before it is back in place.");
  if (!linked()) fail("There is no earlier build here to go back to.");
  const target = id ?? linkedId(path.join(builds, "previous"));
  const known = finishedBuilds().map((build) => build.id);
  if (!target || !known.includes(target)) {
    fail(`${target ? `No build ${target} here.` : "No earlier build is recorded."} Builds here:\n${known.map((name) =>
      `  ${name}${name === linkedId(dist) ? " (current)" : ""}`).join("\n")}`);
  }
  useBuild(target);
  console.log(`Now using build ${target}. Restart the rooms server and portal to run it.`);
}

const packing = process.env.npm_command === "pack" || process.env.npm_command === "publish";
const restored = recover();
if (rollback >= 0) goBack(args[rollback + 1], restored);
// `npm install` builds too. It never changes which layout a checkout has, because a package installed from git is built that way.
else if (process.platform !== "win32" && !packing && (linked() || (!args.includes("--prepare") && fs.existsSync(path.join(root, ".git"))))) buildVersioned();
else buildFolder();
