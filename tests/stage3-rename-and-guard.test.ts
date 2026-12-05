import { execFileSync, spawnSync } from "node:child_process";
import { readServerSnapshot } from "../src/server/snapshot.js";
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

describe("multi-recipient tt msg send", () => {
  test("comma-separated recipients and room @mentions each write one event for all named peers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-multi-msg-"));
    cleanups.push(dir);
    const roomDir = path.join(dir, "room");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(roomDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const envFor = (agentId: string) => ({
      TALKING_STICK_DATA_DIR: dataDir,
      TT_HARNESS_AGENT_ID: agentId,
      TALKING_STICK_DISABLE_SKILL_SYNC: "1",
      TT_DISABLE_SERVER_UPGRADE: "1"
    });

    for (const id of ["agy:a1", "claude:c1", "codex:x1", "grok:g1"]) {
      const joined = runBuiltCli(["join", "--json"], envFor(id), roomDir);
      expect(joined.status).toBe(0);
    }

    // 1. Comma-separated multi-recipient send -> ONE event covering all 3 recipients
    const multi = runBuiltCli(["msg", "send", "claude,codex,grok,claude", "one shared update", "--json"], envFor("agy:a1"), roomDir);
    expect(multi.status).toBe(0);
    const multiJson = JSON.parse(multi.stdout) as { event_seq: number; deliveries?: Array<{ agent_id: string }> };
    expect(multiJson.deliveries?.map((d) => d.agent_id).sort()).toEqual(["claude:c1", "codex:x1", "grok:g1"]);

    // 2. Room message with @mentions -> ONE event routed to mentioned peers
    const mentioned = runBuiltCli(["msg", "send", "room", "@claude @grok please review `ignored @codex` and @unknown", "--json"], envFor("agy:a1"), roomDir);
    expect(mentioned.status).toBe(0);
    const mentionedJson = JSON.parse(mentioned.stdout) as { event_seq: number; deliveries?: Array<{ agent_id: string }> };
    expect(mentionedJson.deliveries?.map((d) => d.agent_id).sort()).toEqual(["claude:c1", "grok:g1"]);

    const misspelled = runBuiltCli(["msg", "send", "room", "@gork @codex please review", "--json"], envFor("agy:a1"), roomDir);
    expect(misspelled.status).not.toBe(0);
    expect(JSON.parse(misspelled.stderr)).toMatchObject({
      error: "unknown_recipient",
      message: "No room member matches '@gork'. Wrap a literal @word in backticks."
    });

    for (const body of ["Everyone: as @codex said, the build is green.", "`@literal` goes to the whole room."]) {
      const broadcast = runBuiltCli(["msg", "send", "room", body, "--json"], envFor("agy:a1"), roomDir);
      expect(broadcast.status).toBe(0);
    }

    // Successful sends create one event each. The misspelled list creates none.
    const eventsOut = execFileSync(process.execPath, [CLI, "events", "--all", "--event", "message_sent", "--json"], {
      cwd: roomDir,
      encoding: "utf8",
      env: { ...process.env, ...envFor("agy:a1") }
    });
    const events = (JSON.parse(eventsOut) as { events: Array<{ event_seq: number; event_type: string; payload?: { recipients?: string[]; body?: string } }> })
      .events.filter((event) => event.event_type === "message_sent");
    expect(events).toHaveLength(4);
    expect(events[0].payload?.recipients?.sort()).toEqual(["claude:c1", "codex:x1", "grok:g1"]);
    expect(events[1].payload?.recipients?.sort()).toEqual(["claude:c1", "grok:g1"]);
    expect(events.slice(2).map(event => [event.payload?.body, event.payload?.recipients])).toEqual([
      ["Everyone: as @codex said, the build is green.", undefined],
      ["`@literal` goes to the whole room.", undefined]
    ]);

    // 3. Invalid selectors fail cleanly
    expect(runBuiltCli(["msg", "send", "room,claude", "nope", "--json"], envFor("agy:a1"), roomDir).status).not.toBe(0);
    expect(runBuiltCli(["msg", "send", "claude,", "nope", "--json"], envFor("agy:a1"), roomDir).status).not.toBe(0);
  });
});

describe("room commands under a home too deep for the server's sockets", () => {
  function longHomeFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-long-home-"));
    cleanups.push(dir);
    const home = path.join(dir, "h".repeat(60), "o".repeat(60));
    const roomDir = path.join(dir, "room");
    const dataDir = path.join(dir, "data");
    for (const made of [home, roomDir, dataDir]) fs.mkdirSync(made, { recursive: true });
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USERPROFILE: home,
      TALKING_STICK_DATA_DIR: dataDir,
      TT_HARNESS_AGENT_ID: "claude:long-home",
      TALKING_STICK_DISABLE_SKILL_SYNC: "1"
    };
    // The suite's own short state directory and upgrade switch would hide the default path.
    for (const name of ["TT_SERVER_STATE_DIR", "TT_DISABLE_SERVER_UPGRADE", "XDG_STATE_HOME", "TT_TEST_FORBID_HOME", "TT_TEST_FORBID_XDG"]) {
      delete env[name];
    }
    const run = (args: string[]) => {
      const result = spawnSync(process.execPath, [CLI, ...args], { cwd: roomDir, encoding: "utf8", env });
      return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    };
    return { dataDir, roomDir, env, run };
  }

  test("join and server status both work under a deep home without TT_SERVER_STATE_DIR", () => {
    const { run } = longHomeFixture();
    const joined = run(["join", "--json"]);
    expect(joined.stderr).toBe("");
    expect(joined.status).toBe(0);
    expect(JSON.parse(joined.stdout)).toMatchObject({ agent_id: "claude:long-home" });

    const server = run(["server", "status", "--json"]);
    expect(server.stderr).toBe("");
    expect(server.status).toBe(0);
    expect(JSON.parse(server.stdout)).toEqual({ daemon: "stopped", socket_path: null,
      summary: { total: 0, running: 0, held: 0, stale: 0, folder_missing: 0, paused: 0, stopped: 0 }, workers: [], recent_requests: [] });
  });

  test("the roster reads as no service, so a down preview finds nothing to wait for", () => {
    const { dataDir, roomDir, env, run } = longHomeFixture();
    expect(run(["join", "--json"]).status).toBe(0);
    expect(readServerSnapshot(dataDir, { env: { HOME: env.HOME } })).toEqual({ kind: "none" });

    const preview = spawnSync(process.execPath, [CLI, "down", "--print", "--json"], {
      cwd: roomDir, encoding: "utf8", env: { ...env, TT_HARNESS_AGENT_ID: "human:long-home" }
    });
    expect(preview.stderr).toBe("");
    expect(preview.status).toBe(0);
    // An unreadable roster would list a census entry here and hold the room up.
    expect(JSON.parse(preview.stdout)).toMatchObject({ unmatched_workers: [] });
  });

  test("a recorded earlier worker service under a deep home reports rename_required instead of failing on socket length", () => {
    const { dataDir, env } = longHomeFixture();
    fs.writeFileSync(path.join(dataDir, "supervisor.root.json"), "{}");
    expect(readServerSnapshot(dataDir, { env: { HOME: env.HOME } })).toEqual({ kind: "needs_migration" });
  });
});
