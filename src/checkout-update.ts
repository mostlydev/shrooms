import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readBuildInfo } from "./build-info.js";
import { adoptBuild, usesVersionedBuilds } from "./installed-build.js";

/**
 * Updating a development checkout in place: fetch, build the new commit
 * somewhere that is not running, and only then move the checkout and its
 * build forward. Every command here is fixed; nothing the caller passes is
 * run as a command, and the only values that reach an argument are commit
 * ids this module read from git and checked.
 */

export interface CommandResult { code: number; output: string }

export type CommandRunner = (program: string, args: string[], options: {
  cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; onOutput?: (text: string) => void;
}) => Promise<CommandResult>;

const MAX_OUTPUT = 200_000;

/** Runs one program without a shell and collects what it printed. A program that cannot start or runs too long fails. */
export const systemCommand: CommandRunner = (program, args, options) => new Promise(resolve => {
  let output = "";
  let settled = false;
  const add = (chunk: Buffer | string) => {
    const text = String(chunk);
    output = (output + text).slice(-MAX_OUTPUT);
    options.onOutput?.(text);
  };
  const finish = (code: number) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ code, output });
  };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(program, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    resolve({ code: 127, output: error instanceof Error ? error.message : String(error) });
    return;
  }
  const timer = setTimeout(() => {
    add(`\n${program} was stopped after ${Math.round(options.timeoutMs / 1000)}s.\n`);
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    finish(124);
  }, options.timeoutMs);
  child.stdout?.on("data", add);
  child.stderr?.on("data", add);
  child.once("error", error => { add(`${error.message}\n`); finish(127); });
  child.once("close", code => finish(code ?? 1));
});

/** The update cannot be offered or carried out, for a reason the operator can act on. Nothing was changed. */
export class UpdateRefused extends Error {}

/** A step failed. `output` is the end of what the failing command printed. */
export class UpdateFailed extends Error {
  constructor(message: string, readonly output = "") { super(message); }
}

export interface UpdatePlan {
  /** The commit the checkout is on, and the one it would move to. */
  from: string;
  to: string;
  branch: string;
  upstream: string;
  commits: number;
  /** The newest few commit subjects between the two, for the operator to read. */
  subjects: string[];
  /** Dependencies changed, so they are installed afresh for the new build. */
  lock_changed: boolean;
  /** The package version on the current and target commits, when readable. */
  from_version?: string | null;
  to_version?: string | null;
}

export type UpdateCheck = { kind: "up_to_date"; head: string; branch: string } | { kind: "available"; plan: UpdatePlan };

const COMMIT = /^[0-9a-f]{40,64}$/;
const GIT_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const BUILD_TIMEOUT_MS = 10 * 60_000;

/** Whether this package root is a plain git checkout, which is the only kind updated in place. */
export function isPlainCheckout(root: string): boolean {
  try {
    return fs.statSync(path.join(root, ".git")).isDirectory() && fs.statSync(path.join(root, "package.json")).isFile();
  } catch {
    return false;
  }
}

function workDir(root: string): string {
  // Inside .git: beside the checkout on the same disk, so a finished build moves in by rename, and never a file git reports.
  return path.join(root, ".git", "rooms-update");
}

export function candidateDir(root: string): string { return path.join(workDir(root), "candidate"); }
export function previousDir(root: string): string { return path.join(workDir(root), "previous"); }

/** Variables that point git at a repository other than the one named on its command line. */
const GIT_REDIRECTS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SUPER_PREFIX", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES"];

/** The environment without anything that could send git, or a build that asks git, to another checkout. */
export function withoutGitRedirects(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of GIT_REDIRECTS) delete clean[name];
  return clean;
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...withoutGitRedirects(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
}

async function git(run: CommandRunner, root: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<CommandResult> {
  return run("git", ["-C", root, ...args], { cwd: root, env: gitEnv(), timeoutMs });
}

async function gitValue(run: CommandRunner, root: string, args: string[]): Promise<string | null> {
  const result = await git(run, root, args);
  return result.code === 0 ? result.output.trim() : null;
}

function tail(output: string, lines = 30): string {
  return output.trimEnd().split("\n").slice(-lines).join("\n");
}

/** The tracked files with uncommitted changes, by path. Untracked files do not block an update. */
async function trackedChanges(run: CommandRunner, root: string): Promise<string[]> {
  const status = await git(run, root, ["status", "--porcelain", "--untracked-files=no"]);
  if (status.code !== 0) throw new UpdateRefused("git could not read this checkout's state.");
  return status.output.split("\n").filter(Boolean).map(line => line.slice(3));
}

/**
 * Reads where the checkout is and, after a fetch, where its main branch has
 * moved to. Refuses anything but a clean checkout of the main branch that can
 * fast-forward: no stash, no merge, no rebase is ever attempted.
 */
export async function checkForUpdate(root: string, run: CommandRunner = systemCommand, options: { fetch?: boolean } = {}): Promise<UpdateCheck> {
  if (!isPlainCheckout(root)) throw new UpdateRefused("This installation is not a git checkout, so it is not updated from here.");
  const head = await gitValue(run, root, ["rev-parse", "HEAD"]);
  if (!head || !COMMIT.test(head)) throw new UpdateRefused("git could not read this checkout.");
  const branch = await gitValue(run, root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (!branch) throw new UpdateRefused("This checkout is not on a branch. Check out the main branch, then try again.");
  const upstream = await gitValue(run, root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  if (!upstream || !upstream.includes("/")) {
    throw new UpdateRefused(`The branch ${branch} follows no remote branch, so there is nothing to update from.`);
  }
  const remote = upstream.slice(0, upstream.indexOf("/"));
  // The remote's own default branch when it is recorded; otherwise the two conventional names.
  const remoteDefault = await gitValue(run, root, ["symbolic-ref", "--short", "-q", `refs/remotes/${remote}/HEAD`]);
  const main = remoteDefault ? upstream === remoteDefault : upstream === `${remote}/master` || upstream === `${remote}/main`;
  if (!main) throw new UpdateRefused(`This checkout is on ${branch}, not the main branch. Check out the main branch, then try again.`);
  const changed = await trackedChanges(run, root);
  if (changed.length) {
    throw new UpdateRefused(`This checkout has uncommitted changes in ${changed.slice(0, 5).join(", ")}${
      changed.length > 5 ? ` and ${changed.length - 5} more` : ""}. Commit or discard them, then try again.`);
  }
  if (options.fetch !== false) {
    const fetched = await git(run, root, ["fetch", "--quiet", remote], FETCH_TIMEOUT_MS);
    if (fetched.code !== 0) throw new UpdateFailed(`Could not fetch from ${remote}.`, tail(fetched.output));
  }
  const to = await gitValue(run, root, ["rev-parse", `${upstream}^{commit}`]);
  if (!to || !COMMIT.test(to)) throw new UpdateRefused(`git could not read ${upstream}.`);
  if (to === head) return { kind: "up_to_date", head, branch };
  if ((await git(run, root, ["merge-base", "--is-ancestor", head, to])).code !== 0) {
    throw new UpdateRefused(`This checkout has commits that ${upstream} does not, so it cannot simply move forward. Sort that out in a terminal.`);
  }
  const count = Number(await gitValue(run, root, ["rev-list", "--count", `${head}..${to}`]));
  const subjects = (await gitValue(run, root, ["log", "--format=%s", "-n", "5", `${head}..${to}`]) ?? "").split("\n").filter(Boolean)
    .map(subject => subject.slice(0, 120));
  const lock = await git(run, root, ["diff", "--quiet", head, to, "--", "package-lock.json", "package.json"]);
  const readCommitVersion = async (ref: string): Promise<string | null> => {
    const raw = await gitValue(run, root, ["show", `${ref}:package.json`]);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { version?: unknown };
      return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
    } catch {
      return null;
    }
  };
  const [fromVersion, toVersion] = await Promise.all([readCommitVersion(head), readCommitVersion(to)]);
  return { kind: "available", plan: { from: head, to, branch, upstream, commits: Number.isFinite(count) ? count : 0, subjects,
    lock_changed: lock.code !== 0, from_version: fromVersion, to_version: toVersion } };
}

/** The directory of a program, put first on the search path so the tools beside it are the ones used. */
function pathWith(programDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, PATH: [programDir, env.PATH ?? ""].filter(Boolean).join(path.delimiter) };
}

/**
 * Builds the plan's target commit in a directory of its own. The running
 * build, the checkout and its dependencies are not touched: a failure here
 * leaves everything as it was. `node` is the program the build must run
 * under, normally the one the rooms server runs with, so anything compiled
 * for it matches.
 */
export async function buildCandidate(root: string, plan: UpdatePlan, node: string, run: CommandRunner = systemCommand,
  onOutput?: (text: string) => void): Promise<void> {
  if (!COMMIT.test(plan.to)) throw new UpdateRefused("Invalid target commit.");
  try {
    await buildCandidateSteps(root, plan, node, run, onOutput);
    // Written last: only a build that passed every check can be installed.
    fs.writeFileSync(readyMarker(root), plan.to);
  } catch (error) {
    discardCandidate(root);
    throw error;
  }
}

function readyMarker(root: string): string { return path.join(candidateDir(root), "ready"); }

async function buildCandidateSteps(root: string, plan: UpdatePlan, node: string, run: CommandRunner,
  onOutput?: (text: string) => void): Promise<void> {
  const dir = candidateDir(root);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const archive = path.join(workDir(root), "candidate.tar");
  try {
    const exported = await git(run, root, ["archive", "--format=tar", "-o", archive, plan.to], FETCH_TIMEOUT_MS);
    if (exported.code !== 0) throw new UpdateFailed("Could not read the new commit's files.", tail(exported.output));
    const unpacked = await run("tar", ["-xf", archive, "-C", dir], { cwd: dir, timeoutMs: FETCH_TIMEOUT_MS });
    if (unpacked.code !== 0) throw new UpdateFailed("Could not unpack the new commit's files.", tail(unpacked.output));
  } finally {
    fs.rmSync(archive, { force: true });
  }
  const env = pathWith(path.dirname(node), { ...withoutGitRedirects(), TT_BUILD_COMMIT: plan.to });
  const step = async (label: string, program: string, args: string[], timeoutMs: number) => {
    onOutput?.(`\n$ ${label}\n`);
    const result = await run(program, args, { cwd: dir, env, timeoutMs, ...(onOutput ? { onOutput } : {}) });
    if (result.code !== 0) throw new UpdateFailed(`${label} failed.`, tail(result.output));
  };
  if (plan.lock_changed) {
    // A clean install for the new commit, compiled for the server's Node. It also builds, through the package's prepare step.
    await step("npm ci", "npm", ["ci", "--no-audit", "--no-fund"], INSTALL_TIMEOUT_MS);
    // A package with nothing to install still gets a folder, so the install step swaps like for like.
    fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  } else {
    fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
  }
  await step("npm run build", "npm", ["run", "build"], BUILD_TIMEOUT_MS);
  // The new build must at least start, and must be the commit that was asked for.
  const smoke = await run(node, [path.join(dir, "dist", "cli.js"), "--version"], { cwd: dir, env, timeoutMs: GIT_TIMEOUT_MS });
  if (smoke.code !== 0) throw new UpdateFailed("The new build does not start.", tail(smoke.output));
  if (readBuildInfo(dir).commit !== plan.to) throw new UpdateFailed("The new build is not stamped with the commit that was asked for.");
}

/** Which commit the finished, checked candidate is, or null when there is none. */
export function candidateCommit(root: string): string | null {
  try {
    const ready = fs.readFileSync(readyMarker(root), "utf8").trim();
    return fs.statSync(path.join(candidateDir(root), "dist", "cli.js")).isFile() && readBuildInfo(candidateDir(root)).commit === ready
      ? ready : null;
  } catch {
    return null;
  }
}

export function discardCandidate(root: string): void {
  fs.rmSync(candidateDir(root), { recursive: true, force: true });
}

/**
 * Moves the checkout forward to the plan's target and swaps the candidate's
 * build in. Checked again first: the checkout must still be at the commit
 * the plan started from, clean, and the candidate must be the plan's target.
 *
 * Returns how to undo it. The previous build and dependencies are kept until
 * the next update, so the undo is a rename back, not a rebuild.
 */
export async function installCandidate(root: string, plan: UpdatePlan, run: CommandRunner = systemCommand): Promise<() => Promise<void>> {
  const head = await gitValue(run, root, ["rev-parse", "HEAD"]);
  if (head !== plan.from) throw new UpdateRefused("The checkout moved since this update was prepared. Check for an update again.");
  if ((await trackedChanges(run, root)).length) throw new UpdateRefused("The checkout has uncommitted changes now. Commit or discard them, then check again.");
  if (candidateCommit(root) !== plan.to) throw new UpdateRefused("The prepared build is not the one that was shown. Check for an update again.");
  const candidate = candidateDir(root);
  const candidateModules = path.join(candidate, "node_modules");
  const freshModules = plan.lock_changed && fs.lstatSync(candidateModules, { throwIfNoEntry: false })?.isDirectory() === true;
  if (plan.lock_changed && !freshModules) throw new UpdateRefused("The prepared build has no dependencies of its own. Check for an update again.");
  const previous = previousDir(root);
  fs.rmSync(previous, { recursive: true, force: true });
  fs.mkdirSync(previous, { recursive: true, mode: 0o700 });

  const merged = await git(run, root, ["merge", "--ff-only", plan.to]);
  if (merged.code !== 0) throw new UpdateFailed("The checkout could not move forward to the new commit.", tail(merged.output));
  const versioned = usesVersionedBuilds(root);
  let restoreBuild: (() => void) | null = null;
  const moved: Array<[from: string, to: string]> = [];
  const move = (from: string, to: string) => { fs.renameSync(from, to); moved.push([from, to]); };
  const undo = async () => {
    // Newest first: each rename is put back, then the checkout returns to where it was.
    for (const [from, to] of moved.splice(0).reverse()) fs.renameSync(to, from);
    const reset = await git(run, root, ["reset", "--keep", plan.from]);
    if (reset.code !== 0) throw new UpdateFailed("The checkout could not be put back on its earlier commit.", tail(reset.output));
  };
  try {
    if (freshModules) {
      move(path.join(root, "node_modules"), path.join(previous, "node_modules"));
      move(candidateModules, path.join(root, "node_modules"));
    }
    if (versioned) {
      restoreBuild = adoptBuild(root, candidate, `update-${plan.to.slice(0, 12)}-${Date.now().toString(36)}`);
    } else {
      move(path.join(root, "dist"), path.join(previous, "dist"));
      move(path.join(candidate, "dist"), path.join(root, "dist"));
    }
  } catch (error) {
    await undo();
    throw new UpdateFailed(`The new build could not be moved into place: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (versioned) {
    return async () => {
      // Dependencies first: the earlier build must find its own the moment the link names it again.
      if (freshModules) {
        for (const [from, to] of moved.splice(0).reverse()) fs.renameSync(to, from);
      }
      restoreBuild?.();
      await undo();
      discardCandidate(root);
    };
  }
  return async () => {
    // The failed build goes back beside the candidate, so the previous one can return to its place.
    const failed = path.join(candidate, "dist");
    const failedModules = path.join(candidate, "node_modules");
    fs.rmSync(failed, { recursive: true, force: true });
    if (freshModules) fs.rmSync(failedModules, { recursive: true, force: true });
    moved.splice(0);
    fs.renameSync(path.join(root, "dist"), failed);
    fs.renameSync(path.join(previous, "dist"), path.join(root, "dist"));
    if (freshModules) {
      fs.renameSync(path.join(root, "node_modules"), failedModules);
      fs.renameSync(path.join(previous, "node_modules"), path.join(root, "node_modules"));
    }
    await undo();
    // The build that was undone is not offered again: a later check starts from a fresh one.
    discardCandidate(root);
  };
}
