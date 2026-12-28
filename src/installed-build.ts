import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isStandalone, standaloneRoot } from "./standalone-mode.js";

/**
 * A checkout keeps each build in `.builds/<id>` and `dist` is a link to the
 * current one (scripts/build.cjs). A process therefore has two roots: the
 * build it runs, whose code and themes never change under it, and the
 * checkout, where the current build is found. Without that layout they are
 * the same folder.
 */
const BUILDS = ".builds";
const HOLD_AFTER_MS = 10_000;

/** The build this process runs: the folder above dist/. Kept free of heavy imports, since shell prompts load it. */
function runningRoot(): string {
  return isStandalone() ? standaloneRoot() : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/** The checkout or package a build belongs to: where a path that must outlive this build starts. */
export function installRoot(packageRoot = runningRoot()): string {
  const parent = path.dirname(packageRoot);
  return path.basename(parent) === BUILDS ? path.dirname(parent) : packageRoot;
}

/**
 * The same file by the path that keeps naming the current build, for anything
 * written down and run later. Works on the path alone, so it also gives the
 * same answer for one file in two builds.
 */
export function installedPath(file: string): string {
  const parts = file.split(path.sep);
  const at = parts.lastIndexOf(BUILDS);
  return at > 0 && parts[at + 2] === "dist" ? [...parts.slice(0, at), ...parts.slice(at + 2)].join(path.sep) : file;
}

export function usesVersionedBuilds(root: string): boolean {
  return fs.lstatSync(path.join(root, "dist"), { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

function pointLink(link: string, target: string): void {
  const next = `${link}.${process.pid}.next`;
  fs.rmSync(next, { force: true });
  fs.symlinkSync(target, next, "dir");
  fs.renameSync(next, link);
}

/**
 * Makes a finished build of `from` the checkout's current one, and returns how
 * to undo it. The build it replaces is not touched. Only for a checkout that
 * already uses versioned builds.
 */
export function adoptBuild(root: string, from: string, id: string): () => void {
  const before = fs.readlinkSync(path.join(root, "dist"));
  const target = path.join(root, BUILDS, id);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  if (fs.existsSync(path.join(from, "themes"))) fs.cpSync(path.join(from, "themes"), path.join(target, "themes"), { recursive: true });
  fs.copyFileSync(path.join(from, "package.json"), path.join(target, "package.json"));
  fs.renameSync(path.join(from, "dist"), path.join(target, "dist"));
  const previous = path.join(root, BUILDS, "previous");
  const previousBefore = fs.lstatSync(previous, { throwIfNoEntry: false }) ? fs.readlinkSync(previous) : null;
  const earlier = path.dirname(path.resolve(root, before));
  if (path.dirname(earlier) === path.join(root, BUILDS)) pointLink(previous, path.basename(earlier));
  pointLink(path.join(root, "dist"), path.join(BUILDS, id, "dist"));
  return () => {
    pointLink(path.join(root, "dist"), before);
    // The build before this one is again what a rollback goes to.
    if (previousBefore === null) fs.rmSync(previous, { force: true });
    else pointLink(previous, previousBefore);
  };
}

/**
 * Keeps this process's build from being cleaned up while it runs. Modules and
 * themes are read when first needed, which can be days in. Short commands
 * finish long before a build is old enough to be removed, so they leave nothing.
 */
export function holdRunningBuild(packageRoot = runningRoot(), afterMs = HOLD_AFTER_MS): void {
  if (installRoot(packageRoot) === packageRoot) return;
  setTimeout(() => {
    const file = path.join(packageRoot, "in-use", String(process.pid));
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
    } catch {
      return; // A sandbox can forbid the write. The newest builds are kept regardless.
    }
    process.once("exit", () => { try { fs.unlinkSync(file); } catch { /* a dead pid holds nothing */ } });
  }, afterMs).unref();
}
