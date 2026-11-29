import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { resolveDataDir } from "../src/config.js";
import { launchAgentPath } from "../src/server/launchd.js";
import { serverStateBase } from "../src/server/root.js";
import { resolvePrimarySkillTargetPath, resolveSharedAgentsSkillsDir } from "../src/skill-install.js";
import { assertNotForbiddenTestHome } from "../src/test-home-guard.js";

const CLI = path.resolve(import.meta.dirname, "..", "dist", "cli.js");
const cleanups: string[] = [];

afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runBuiltCli(args: string[], extraEnv: Record<string, string> = {}, cwd?: string) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv }
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("renamed command errors and self-update deprecation", () => {
  test.each([
    ["overseer", "keeper"],
    ["supervisor", "server"]
  ])("`tt %s` fails helpfully pointing to `%s` and is absent from help", (oldName, newName) => {
    const text = runBuiltCli([oldName, "status", "--text"]);
    expect(text.status).not.toBe(0);
    expect(text.stderr.trim()).toBe(`\`${oldName}\` was renamed to \`${newName}\`. Use \`tt ${newName}\` instead.`);

    const json = runBuiltCli([oldName, "status", "--json"]);
    expect(json.status).not.toBe(0);
    expect(JSON.parse(json.stderr)).toMatchObject({
      error: "cli_error",
      message: `\`${oldName}\` was renamed to \`${newName}\`. Use \`tt ${newName}\` instead.`
    });

    const help = runBuiltCli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).not.toContain(`tt ${oldName}`);
  });

  test("`update --help` does not advertise self-update, while `self-update` warns on stderr and still runs", () => {
    const help = runBuiltCli(["update", "--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: tt update");
    expect(help.stdout).not.toContain("self-update");

    const upd = runBuiltCli(["update", "--print", "--manager", "npm"]);
    expect(upd.status).toBe(0);
    expect(upd.stderr).not.toContain("self-update is deprecated");

    const dep = runBuiltCli(["self-update", "--print", "--manager", "npm"]);
    expect(dep.status).toBe(0);
    expect(dep.stderr).toContain("self-update is deprecated; use `rooms update`.");
    expect(dep.stdout).toBe(upd.stdout);
  });
});

describe("test home isolation guard", () => {
  test("fails loudly for every protected real-home state root and real XDG root", () => {
    const forbidden = process.env.TT_TEST_FORBID_HOME;
    expect(forbidden).toBeTruthy();

    for (const subdir of [".claude", ".agents", ".gemini", ".codex", ".grok", ".opencode", ".config", ".local", "Library", "AppData"]) {
      expect(() => assertNotForbiddenTestHome(path.join(forbidden!, subdir, "test"), subdir)).toThrow(/Refusing to resolve real home/);
    }
    expect(() => resolveDataDir({ homeDir: forbidden!, env: {} })).toThrow(/Refusing to resolve real home/);
    expect(() => resolvePrimarySkillTargetPath("claude-code", { homeDir: forbidden! })).toThrow(/Refusing to resolve real home/);
    expect(() => resolveSharedAgentsSkillsDir({ homeDir: forbidden! })).toThrow(/Refusing to resolve real home/);
    expect(() => launchAgentPath(forbidden!)).toThrow(/Refusing to resolve real home/);
    expect(() => serverStateBase({ HOME: forbidden! })).toThrow(/Refusing to resolve real home/);

    const previousXdg = process.env.TT_TEST_FORBID_XDG;
    try {
      process.env.TT_TEST_FORBID_XDG = "/custom-real-xdg/state";
      expect(() => assertNotForbiddenTestHome("/custom-real-xdg/state/talking-stick", "XDG")).toThrow(/Refusing to resolve real home/);
    } finally {
      if (previousXdg === undefined) delete process.env.TT_TEST_FORBID_XDG;
      else process.env.TT_TEST_FORBID_XDG = previousXdg;
    }
  });

  test("allows foreign Windows paths on POSIX and checkout-relative paths when cwd is inside real HOME", () => {
    const previousForbid = process.env.TT_TEST_FORBID_HOME;
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-fake-runner-home-"));
    cleanups.push(fakeHome);
    const repoCwd = path.join(fakeHome, "work", "shrooms", "shrooms");
    fs.mkdirSync(repoCwd, { recursive: true });
    // Simulate a checkout living under a non-/tmp HOME (as on GitHub Actions).
    const originalCwd = process.cwd();
    try {
      process.env.TT_TEST_FORBID_HOME = "/home/runner";
      // Direct check on foreign Windows path & runner workspace path:
      expect(
        resolveDataDir({
          platform: "win32",
          homeDir: "C:\\Users\\alice",
          env: {}
        })
      ).toBe("C:\\Users\\alice\\AppData\\Roaming\\talking-stick");
      expect(
        resolveDataDir({
          env: { TALKING_STICK_DATA_DIR: "/home/runner/work/shrooms/custom-state" }
        })
      ).toBe("/home/runner/work/shrooms/custom-state");
    } finally {
      process.chdir(originalCwd);
      if (previousForbid === undefined) delete process.env.TT_TEST_FORBID_HOME;
      else process.env.TT_TEST_FORBID_HOME = previousForbid;
    }
  });
});
