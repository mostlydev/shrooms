import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BUILD = `
const fs = require("node:fs");
const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
if (fs.existsSync("break-build")) { console.error("error TS1005: the fixture build is broken"); process.exit(2); }
fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist");
fs.writeFileSync("dist/cli.js", fs.existsSync("break-start") ? "process.exit(3);" : "console.log(" + JSON.stringify(version) + ");");
`;

/**
 * A small package with a remote: the shape of a development checkout, built
 * by a script instead of a compiler. `cleanup` receives the folder to remove afterwards.
 */
export function updateCheckoutFixture(cleanup: string[]) {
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
