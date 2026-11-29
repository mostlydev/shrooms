import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { resolveDataDir } from "../src/config.js";
import { launchAgentPath } from "../src/server/launchd.js";
import { serverStateBase } from "../src/server/root.js";
import { resolvePrimarySkillTargetPath, resolveSharedAgentsSkillsDir } from "../src/skill-install.js";

const CLI = path.resolve(import.meta.dirname, "..", "dist", "cli.js");

function runBuiltCli(args: string[], extraEnv: Record<string, string> = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return { status: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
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
    expect(upd.stderr).toBe("");

    // Use spawnSync-equivalent via shell wrapper or capture both streams cleanly
    const dep = execFileSync(process.execPath, [
      "-e",
      `const { spawnSync } = require("node:child_process");
       const r = spawnSync(process.execPath, [${JSON.stringify(CLI)}, "self-update", "--print", "--manager", "npm"], { encoding: "utf8" });
       process.stdout.write(JSON.stringify({ status: r.status, stdout: r.stdout, stderr: r.stderr }));`
    ], { encoding: "utf8" });
    const parsed = JSON.parse(dep) as { status: number; stdout: string; stderr: string };
    expect(parsed.status).toBe(0);
    expect(parsed.stderr).toContain("self-update is deprecated; use `rooms update`.");
    expect(parsed.stdout).toBe(upd.stdout);
  });
});

describe("test home isolation guard", () => {
  test("fails loudly if code resolves the real user home for skills, LaunchAgents, data, or server state", () => {
    const forbidden = process.env.TT_TEST_FORBID_HOME;
    expect(forbidden).toBeTruthy();
    expect(() => resolveDataDir({ homeDir: forbidden!, env: {} })).toThrow(/Refusing to resolve real home/);
    expect(() => resolvePrimarySkillTargetPath("claude-code", { homeDir: forbidden! })).toThrow(/Refusing to resolve real home/);
    expect(() => resolveSharedAgentsSkillsDir({ homeDir: forbidden! })).toThrow(/Refusing to resolve real home/);
    expect(() => launchAgentPath(forbidden!)).toThrow(/Refusing to resolve real home/);
    expect(() => serverStateBase({ HOME: forbidden! })).toThrow(/Refusing to resolve real home/);
  });
});
