#!/usr/bin/env node
// Records which source a build came from, so a long-running process can say
// what it loaded and notice when a newer build has replaced it on disk.
// Never fails the build: without git the stamp carries the version alone.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const dist = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, "dist");
// git is asked about this folder only, whatever repository the caller's environment points at.
const env = { ...process.env };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SUPER_PREFIX", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES"]) delete env[name];
const git = (args) => {
  try {
    return execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return null;
  }
};

let version = "unknown";
try { version = String(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version); } catch { /* keep unknown */ }
// Only a checkout of this package counts: a tarball unpacked inside another repository has no commit of its own.
const top = git(["rev-parse", "--show-toplevel"]);
const own = top !== null && fs.realpathSync(top) === fs.realpathSync(root);
// A build made from exported files has no checkout to ask, so whoever exported them names the commit.
const named = /^[0-9a-f]{40,64}$/.test(process.env.TT_BUILD_COMMIT || "") ? process.env.TT_BUILD_COMMIT : null;
const commit = own ? git(["rev-parse", "HEAD"]) : named;
const changes = own && commit ? git(["status", "--porcelain", "--untracked-files=no"]) : null;

try {
  fs.writeFileSync(path.join(dist, "build.json"), `${JSON.stringify({
    version, commit, modified: Boolean(changes), built_at: new Date().toISOString()
  }, null, 2)}\n`);
} catch { /* a build without a stamp still runs */ }
