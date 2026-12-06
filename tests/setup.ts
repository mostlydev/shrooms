import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export default function setup() {
  const realHome = process.env.HOME && path.isAbsolute(process.env.HOME) ? path.resolve(process.env.HOME) : os.homedir();
  const realXdg = [process.env.XDG_DATA_HOME, process.env.XDG_CONFIG_HOME, process.env.XDG_STATE_HOME]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value && path.isAbsolute(value)))
    .map((value) => path.resolve(value));
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "talking-stick-test-home-"));
  process.env.TT_TEST_FORBID_HOME = realHome;
  if (realXdg.length > 0) process.env.TT_TEST_FORBID_XDG = [...new Set(realXdg)].join(path.delimiter);
  process.env.HOME = testHome;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "talking-stick-test-data-"));
  process.env.TALKING_STICK_DATA_DIR = tempDir;
  // Server state and sockets never land in the real user directories during tests.
  const stateDir = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "tt-svs-"));
  process.env.TT_SERVER_STATE_DIR = stateDir;
  const socketDir = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "tt-svk-"));
  process.env.TT_SERVER_SOCKET_DIR = socketDir;
  process.env.TT_NO_AUTO_UPDATE = "1";
  process.env.TT_DISABLE_KEEPER_PROMPTS = "1";
  // No test may bring a desktop app forward on the machine that runs the suite.
  process.env.TT_DISABLE_KEEPER_OPEN = "1";
  process.env.TALKING_STICK_DISABLE_SKILL_SYNC = "1";
  process.env.TT_DISABLE_SERVER_UPGRADE = "1";
  // A test shell inside a harness should not supply live session or config-dir overrides.
  for (const name of [
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_TRAJECTORY_ID",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "GROK_HOME",
    "TT_SERVER_ENDPOINT",
    "TT_SERVER_TOKEN",
    "TT_SERVER_PROCESS_FILE"
  ]) {
    delete process.env[name];
  }
  // Terminal-mode chat tests drive Node's readline directly, and readline
  // silently disables line editing under TERM=dumb (as in Grok tool shells).
  // Pin a capable terminal so those tests do not depend on the caller's TERM;
  // chatTerminalCapable covers the dumb-terminal product path explicitly.
  if (!process.env.TERM || process.env.TERM === "dumb") {
    process.env.TERM = "xterm-256color";
  }

  return () => {
    fs.rmSync(testHome, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  };
}
