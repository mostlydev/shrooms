import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import { readBuildInfo } from "../src/build-info.js";

const cleanup: string[] = [];
afterEach(() => { for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function packageRoot(stamp?: unknown): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-build-info-"));
  cleanup.push(root);
  fs.mkdirSync(path.join(root, "dist"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "9.8.7" }));
  if (stamp !== undefined) fs.writeFileSync(path.join(root, "dist", "build.json"), typeof stamp === "string" ? stamp : JSON.stringify(stamp));
  return root;
}

test("a stamped build is known by its version, commit and build time", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const first = readBuildInfo(packageRoot({ version: "9.8.7", commit, modified: false, built_at: "2026-01-01T00:00:00.000Z" }));
  expect(first).toMatchObject({ version: "9.8.7", commit, built_at: "2026-01-01T00:00:00.000Z", label: "9.8.7 · 0123456" });
  // The same commit built again is a different build on disk.
  const again = readBuildInfo(packageRoot({ version: "9.8.7", commit, modified: false, built_at: "2026-01-01T00:05:00.000Z" }));
  expect(again.id).not.toBe(first.id);
  expect(readBuildInfo(packageRoot({ version: "9.8.7", commit, modified: true, built_at: "x" })).label).toBe("9.8.7 · 0123456 (modified)");
});

test("a build without a usable stamp is known by the package version alone", () => {
  for (const stamp of [undefined, "not json", [], { commit: "zz; rm -rf", built_at: 5 }]) {
    expect(readBuildInfo(packageRoot(stamp))).toEqual({ id: "9.8.7++", version: "9.8.7", commit: null, built_at: null, label: "9.8.7" });
  }
});

test("the build script's stamp records the checkout's commit and is read back", () => {
  const root = packageRoot();
  fs.mkdirSync(path.join(root, "scripts"));
  fs.copyFileSync(path.resolve("scripts/stamp-build.cjs"), path.join(root, "scripts", "stamp-build.cjs"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  // Outside a checkout the stamp carries the version alone.
  execFileSync(process.execPath, [path.join(root, "scripts", "stamp-build.cjs")], { env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(root) } });
  expect(readBuildInfo(root)).toMatchObject({ version: "9.8.7", commit: null, label: "9.8.7" });
  git("init", "-q");
  fs.writeFileSync(path.join(root, ".gitignore"), "dist\n");
  git("add", "package.json", ".gitignore", "scripts");
  git("commit", "-q", "-m", "fixture");
  execFileSync(process.execPath, [path.join(root, "scripts", "stamp-build.cjs")]);
  const head = git("rev-parse", "HEAD");
  expect(readBuildInfo(root)).toMatchObject({ commit: head, label: `9.8.7 · ${head.slice(0, 7)}` });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "9.8.8" }));
  execFileSync(process.execPath, [path.join(root, "scripts", "stamp-build.cjs")]);
  expect(readBuildInfo(root).label).toBe(`9.8.8 · ${head.slice(0, 7)} (modified)`);
});
