import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { confinedKeeperCommand, createKeeperProfile, inspectKeeperProfile, reserveKeeperThread, rememberKeeperThread } from "../src/server/adapters/codex-keeper-profile.js";

let scratch: string | undefined;
afterEach(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

function prepare() {
  const state = scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keeper test-")));
  const id = randomBytes(16).toString("hex");
  const cwd = createKeeperProfile(state, id);
  const dirs = inspectKeeperProfile(state, id);
  expect(dirs.cwd).toBe(cwd);
  return { state, id, ...dirs };
}

it.skipIf(process.platform === "darwin")("refuses unsupported platforms before any profile creation", () => {
  const state = scratch = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-profile-"));
  expect(() => createKeeperProfile(state, "0".repeat(32))).toThrow(/isolation/);
  expect(fs.readdirSync(state)).toEqual([]);
});

describe.skipIf(process.platform !== "darwin")("private Codex keeper on macOS", () => {
  it("uses an empty cwd and independent homes with no inherited worker or provider settings", () => {
    const { state, id, cwd, profile, home, tmp } = prepare();
    const launch = confinedKeeperCommand(state, id, fs.realpathSync(process.execPath));
    expect(launch.signInNeeded).toBe(true);
    expect(launch.env).toEqual({ HOME: home, CODEX_HOME: profile, TMPDIR: tmp, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" });
    expect(launch.cwd).toBe(cwd);
    expect(launch.args.slice(-3)).toEqual(["app-server", "--listen", "stdio://"]);
    expect(() => createKeeperProfile(state, id)).toThrow(/isolation/);
    expect(() => inspectKeeperProfile(state, "../other")).toThrow(/isolation/);
    fs.rmdirSync(cwd);
    expect(() => inspectKeeperProfile(state, id)).toThrow(/isolation/);
    expect(fs.existsSync(cwd)).toBe(false);
  });

  it("cannot resume a different thread or start fresh after a crash", () => {
    const { root } = prepare();
    expect(() => reserveKeeperThread(root, "foreign")).toThrow(/isolation/);
    reserveKeeperThread(root);
    expect(() => reserveKeeperThread(root)).toThrow(/isolation/);
    expect(() => reserveKeeperThread(root, "guessed")).toThrow(/isolation/);
    rememberKeeperThread(root, "owned");
    reserveKeeperThread(root, "owned");
    expect(() => reserveKeeperThread(root, "other")).toThrow(/isolation/);
    expect(() => rememberKeeperThread(root, "other")).toThrow(/isolation/);
    expect(() => reserveKeeperThread(root)).toThrow(/isolation/);
  });

  it.each(["config.toml", "AGENTS.md", "hooks.json", "rules", "plugins"])("rejects unexpected %s", name => {
    const { state, id, profile } = prepare();
    fs.writeFileSync(path.join(profile, name), "");
    expect(() => inspectKeeperProfile(state, id)).toThrow(/isolation/);
  });

  it("rejects replaced profile paths, linked files and nonempty workspaces", () => {
    const { state, id, cwd, profile, home } = prepare();
    const marker = path.join(cwd, "scratch");
    fs.writeFileSync(marker, "", { mode: 0o600 });
    expect(() => inspectKeeperProfile(state, id)).toThrow(/isolation/);
    fs.renameSync(marker, path.join(state, "marker"));
    const link = path.join(profile, "auth.json");
    fs.linkSync(path.join(state, "marker"), link);
    expect(() => inspectKeeperProfile(state, id)).toThrow(/isolation/);
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(state, "missing"), link);
    expect(() => inspectKeeperProfile(state, id)).toThrow(/isolation/);
    fs.unlinkSync(link);
    fs.rmdirSync(profile);
    fs.symlinkSync(home, profile);
    expect(() => inspectKeeperProfile(state, id)).toThrow(/isolation/);
  });

  it("confines the child before launch, even when the executable itself attempts access", () => {
    const { state, id } = prepare();
    const outside = path.join(state, "synthetic-rooms-data");
    fs.writeFileSync(outside, "scratch only");
    const native = fs.realpathSync(process.execPath);
    const { command, args, env, cwd } = confinedKeeperCommand(state, id, native);
    const prefix = args.slice(0, args.lastIndexOf(native) + 1);
    const script = `
      const fs = require("node:fs");
      fs.writeFileSync(process.env.TMPDIR + "/ok", "ok");
      for (const access of [
        () => fs.readFileSync(process.argv[1]),
        () => fs.writeFileSync("unexpected", "no")
      ]) {
        try { access(); process.exit(2); } catch (err) {
          if (!["EPERM","EACCES"].includes(err.code)) throw err;
        }
      }
      const child = require("node:child_process").spawnSync("/usr/bin/true", []);
      if (!["EPERM","EACCES"].includes(child.error?.code)) process.exit(3);
      console.log("confined");
    `;
    const result = spawnSync(command, [...prefix, "-e", script, outside], { cwd, env, timeout: 8000, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("confined");
  }, 10000);
});
