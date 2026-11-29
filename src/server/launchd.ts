import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../atomic-write.js";
import { assertNotForbiddenTestHome } from "../test-home-guard.js";

// The server as a macOS user agent. It is installed by tt server
// install, or by tt up --headless when no server runs for that data
// directory; only tt server uninstall removes it.

export const LAUNCHD_LABEL = "com.talking-stick.server";
export const PREVIOUS_LAUNCHD_LABEL = "com.talking-stick.supervisor";
export const DEFAULT_BOOTOUT_WAIT_MS = 30_000;
export const DEFAULT_POLL_INTERVAL_MS = 100;
export const DEFAULT_BOOTSTRAP_RETRIES = 3;
export const DEFAULT_BOOTSTRAP_RETRY_DELAY_MS = 250;

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export interface ParsedLaunchAgentPlist {
  label: string | null;
  program: string[];
  dataDir: string | null;
  stateBase: string | null;
  socketBase: string | null;
  searchPath: string | null;
  logPath: string | null;
}

export function parseLaunchAgentPlist(plist: string, stateKey = "TT_SERVER_STATE_DIR"): ParsedLaunchAgentPlist {
  const stringFor = (key: string): string | null => {
    const match = new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`).exec(plist);
    return match ? unescapeXml(match[1]) : null;
  };
  const arrayMatch = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist);
  const program: string[] = [];
  if (arrayMatch) {
    for (const match of arrayMatch[1].matchAll(/<string>([\s\S]*?)<\/string>/g)) {
      program.push(unescapeXml(match[1]));
    }
  }
  return {
    label: stringFor("Label"),
    program,
    dataDir: stringFor("TALKING_STICK_DATA_DIR"),
    stateBase: stringFor(stateKey),
    socketBase: stringFor("TT_SERVER_SOCKET_DIR"),
    searchPath: stringFor("PATH"),
    logPath: stringFor("StandardOutPath")
  };
}

export function readInstalledLaunchAgent(homeDir = os.homedir(), previous = false): {
  path: string;
  raw: string;
  parsed: ParsedLaunchAgentPlist;
} | null {
  const file = launchAgentPath(homeDir, previous ? PREVIOUS_LAUNCHD_LABEL : LAUNCHD_LABEL);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return { path: file, raw, parsed: parseLaunchAgentPlist(raw, previous ? "TT_SUPERVISOR_STATE_DIR" : undefined) };
}

/** Keep the old release executable available if post-install advances current. */
export function pinPreviousLauncher(): boolean {
  const previous = readInstalledLaunchAgent(undefined, true);
  if (!previous) return false;
  const file = `${previous.path}.rollback-executable`;
  const executable = previous.parsed.program[0];
  if (executable && path.basename(path.dirname(executable)) === "current" && !fs.existsSync(file)) {
    writeFileAtomic(file, fs.realpathSync(executable), 0o600);
  }
  return true;
}

type InstalledLaunchAgent = NonNullable<ReturnType<typeof readInstalledLaunchAgent>>;

export function previousRollbackProgram(previous: InstalledLaunchAgent): string[] {
  const program = [...previous.parsed.program];
  const pin = `${previous.path}.rollback-executable`;
  if (fs.existsSync(pin)) program[0] = fs.readFileSync(pin, "utf8").trim();
  return program;
}

export function restorePreviousLauncher(previous: InstalledLaunchAgent, program: string[]): void {
  const args = program.map(arg => `    <string>${xml(arg)}</string>`).join("\n");
  const plist = previous.raw.replace(/(<key>ProgramArguments<\/key>\s*<array>)[\s\S]*?(<\/array>)/,
    (_all, start, end) => `${start}\n${args}\n  ${end}`);
  writeFileAtomic(previous.path, plist, 0o644);
}

/**
 * What the agent runs. A compiled binary is its own entry point; an
 * installed release runs through <install-dir>/current, which self-update
 * moves, so the agent follows updates. Under Node, node runs the package's
 * cli.js.
 */
export function serverProgram(input: { standalone: boolean; execPath: string; cliEntry: string; releaseRoot: string | null }): string[] {
  if (!input.standalone) return [input.execPath, input.cliEntry, "server", "run"];
  const executable = input.releaseRoot
    ? path.join(path.dirname(path.dirname(input.releaseRoot)), "current", path.basename(input.execPath))
    : input.execPath;
  return [executable, "server", "run"];
}

export function launchAgentPath(homeDir = os.homedir(), label = LAUNCHD_LABEL): string {
  return assertNotForbiddenTestHome(path.join(homeDir, "Library", "LaunchAgents", `${label}.plist`), "LaunchAgents");
}

export function launchdDomain(): string {
  return `gui/${process.getuid?.() ?? 0}`;
}

/** The agent runs tt server run for one data directory, with owner-only files. */
export function launchAgentPlist(input: { program: string[]; dataDir: string; logPath: string; stateBase?: string; socketBase?: string; searchPath?: string }): string {
  const args = input.program.map((arg) => `    <string>${xml(arg)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TALKING_STICK_DATA_DIR</key>
    <string>${xml(input.dataDir)}</string>${input.stateBase ? `
    <key>TT_SERVER_STATE_DIR</key>
    <string>${xml(input.stateBase)}</string>` : ""}${input.socketBase ? `
    <key>TT_SERVER_SOCKET_DIR</key>
    <string>${xml(input.socketBase)}</string>` : ""}${input.searchPath ? `
    <key>PATH</key>
    <string>${xml(input.searchPath)}</string>` : ""}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${xml(input.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(input.logPath)}</string>
</dict>
</plist>
`;
}

export type LaunchctlRunner = (args: string[]) => string | void;

export const systemLaunchctl: LaunchctlRunner = (args) =>
  execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export function defaultSleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
}

function formatLaunchctlError(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    const raw = (error as { stderr?: string | Buffer }).stderr;
    const text = (Buffer.isBuffer(raw) ? raw.toString("utf8") : typeof raw === "string" ? raw : "").trim();
    if (text) return text;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface LaunchAgentRuntime {
  loaded: boolean;
  pid: number | null;
  program: string | null;
}

export function readLaunchAgentRuntime(launchctl: LaunchctlRunner = systemLaunchctl, label = LAUNCHD_LABEL): LaunchAgentRuntime {
  try {
    const out = launchctl(["print", `${launchdDomain()}/${label}`]);
    if (typeof out !== "string") return { loaded: true, pid: null, program: null };
    const pidMatch = /\bpid\s*=\s*(\d+)/.exec(out);
    const programMatch = /\bprogram\s*=\s*(.+)/.exec(out);
    return {
      loaded: true,
      pid: pidMatch ? Number.parseInt(pidMatch[1], 10) : null,
      program: programMatch ? programMatch[1].trim() : null
    };
  } catch {
    return { loaded: false, pid: null, program: null };
  }
}

export function waitForLaunchAgentAbsent(
  launchctl: LaunchctlRunner,
  domain: string,
  options: { timeoutMs: number; pollIntervalMs: number; sleep: (ms: number) => void },
  label = LAUNCHD_LABEL
): boolean {
  const deadline = Date.now() + Math.max(0, options.timeoutMs);
  for (;;) {
    try {
      launchctl(["print", `${domain}/${label}`]);
    } catch {
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    options.sleep(Math.min(Math.max(1, options.pollIntervalMs), remaining));
  }
}

function bootstrapWithRetries(
  launchctl: LaunchctlRunner,
  domain: string,
  file: string,
  options: { retries: number; retryDelayMs: number; sleep: (ms: number) => void }
): void {
  const maxAttempts = 1 + Math.max(0, options.retries);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      launchctl(["bootstrap", domain, file]);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        options.sleep(Math.max(0, options.retryDelayMs) * attempt);
      }
    }
  }
  throw lastError;
}

export interface InstallLaunchAgentOptions {
  program: string[];
  dataDir: string;
  logPath: string;
  stateBase?: string;
  socketBase?: string;
  searchPath?: string;
  homeDir?: string;
  launchctl?: LaunchctlRunner;
  replace?: boolean;
  bootoutWaitMs?: number;
  pollIntervalMs?: number;
  bootstrapRetries?: number;
  bootstrapRetryDelayMs?: number;
  sleep?: (ms: number) => void;
}

/**
 * Writes the plist and bootstraps it. By default a loaded agent is booted out
 * first and waited until absent before bootstrapping (with retries and rollback
 * to the previous plist on failure); replace: false never ejects a loaded
 * server, and bootstrapping then fails if one is loaded.
 */
export function installLaunchAgent(input: InstallLaunchAgentOptions): string {
  if (process.platform !== "darwin" && !input.launchctl) throw new Error("tt server install supports macOS launchd only.");
  // The agent must run something that exists, not report installed and fail at login.
  const [executable, script] = input.program;
  if (!executable || !fs.existsSync(executable)) throw new Error(`The server's executable ${executable ?? ""} does not exist.`);
  if (script && script !== "server" && !fs.existsSync(script)) throw new Error(`The server's entry ${script} does not exist.`);
  const file = launchAgentPath(input.homeDir);
  const previousPlist = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const nextPlist = launchAgentPlist(input);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(input.logPath), { recursive: true, mode: 0o700 });
  const domain = launchdDomain();
  const launchctl = input.launchctl ?? systemLaunchctl;
  const sleep = input.sleep ?? defaultSleepSync;
  const replace = input.replace !== false;
  const bootoutWaitMs = input.bootoutWaitMs ?? DEFAULT_BOOTOUT_WAIT_MS;
  const retries = input.bootstrapRetries ?? DEFAULT_BOOTSTRAP_RETRIES;
  const retryDelayMs = input.bootstrapRetryDelayMs ?? DEFAULT_BOOTSTRAP_RETRY_DELAY_MS;
  if (replace) {
    try { launchctl(["bootout", `${domain}/${LAUNCHD_LABEL}`]); } catch { /* not loaded */ }
    const absent = waitForLaunchAgentAbsent(launchctl, domain, {
      timeoutMs: bootoutWaitMs,
      pollIntervalMs: input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      sleep
    });
    if (!absent) {
      const waitedSeconds = Math.max(1, Math.round(bootoutWaitMs / 1000));
      throw new Error(
        `The previous server user agent was still loaded after ${waitedSeconds}s; aborted before overwriting ${file}. ` +
        `Check its status with: launchctl print ${domain}/${LAUNCHD_LABEL}`
      );
    }
  }
  writeFileAtomic(file, nextPlist, 0o644);
  try {
    bootstrapWithRetries(launchctl, domain, file, {
      retries: replace ? retries : 0,
      retryDelayMs,
      sleep
    });
    return file;
  } catch (bootstrapError) {
    if (!replace) {
      try {
        if (previousPlist !== null) writeFileAtomic(file, previousPlist, 0o644);
        else fs.rmSync(file, { force: true });
      } catch { /* best-effort restore */ }
      throw bootstrapError;
    }
    if (previousPlist !== null) {
      writeFileAtomic(file, previousPlist, 0o644);
      try {
        bootstrapWithRetries(launchctl, domain, file, {
          retries: Math.max(1, retries),
          retryDelayMs,
          sleep
        });
      } catch (rollbackError) {
        throw new Error(
          `Failed to load the new server user agent (${formatLaunchctlError(bootstrapError)}), ` +
          `and reloading the previous plist also failed (${formatLaunchctlError(rollbackError)}). ` +
          `The previous plist has been restored at ${file}, and the server service is now unloaded. ` +
          `Load that previous plist manually with: launchctl bootstrap ${domain} ${file}`
        );
      }
      throw new Error(
        `Failed to load the new server user agent (${formatLaunchctlError(bootstrapError)}). ` +
        `Restored and reloaded the previous plist at ${file} so the server stays running.`
      );
    }
    throw new Error(
      `Failed to load the server user agent (${formatLaunchctlError(bootstrapError)}). ` +
      `The server service is now unloaded (plist at ${file}). ` +
      `Load it manually with: launchctl bootstrap ${domain} ${file}`
    );
  }
}

export function uninstallLaunchAgent(input: { homeDir?: string; launchctl?: LaunchctlRunner } = {}): boolean {
  const file = launchAgentPath(input.homeDir);
  const launchctl = input.launchctl ?? systemLaunchctl;
  try { launchctl(["bootout", `${launchdDomain()}/${LAUNCHD_LABEL}`]); } catch { /* not loaded */ }
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}
