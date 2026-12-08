// Chrome launched under a scratch HOME asks macOS for "Chrome Safe Storage"
// in a login keychain that is not there. SecurityAgent then shows
// "Keychain Not Found". --use-mock-keychain skips that lookup on macOS.
// --password-store=basic is the Linux counterpart and is harmless beside it.
// The profile directory is always under the scratch tree, never the real
// Chrome profile.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const CHROME_SCRATCH_ARGS = "--use-mock-keychain,--password-store=basic";
export const CHROME_ISOLATION_FLAGS = ["--use-mock-keychain", "--password-store=basic"];

export function scratchChromeProfile(scratch) {
  const dir = path.join(scratch, "chrome-profile");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

export function chromeExecutable() {
  if (process.env.ROOMS_TRY_CHROME) return process.env.ROOMS_TRY_CHROME;
  if (process.platform === "darwin") return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (process.platform === "linux") return "google-chrome";
  return "";
}

/** agent-browser arguments every scratch Chrome launch must include. */
export function agentBrowserScratchArgs(scratch) {
  return ["--args", CHROME_SCRATCH_ARGS, "--profile", scratchChromeProfile(scratch)];
}

/** Direct Chrome argv for a headed scratch window. The URL is last. */
export function scratchChromeLaunchArgs(scratch, url) {
  return [
    ...CHROME_ISOLATION_FLAGS,
    `--user-data-dir=${scratchChromeProfile(scratch)}`,
    "--no-first-run",
    url
  ];
}

/**
 * Open a headed Chrome for a scratch approval page.
 * Spawns the browser binary itself. `open` and `xdg-open` would reuse the
 * default browser and its real profile, and they return before any flags apply.
 * Resolves once the process has started. The abort signal closes that process.
 */
export function openScratchChrome(scratch, url, signal) {
  const executable = chromeExecutable();
  if (!executable) return Promise.reject(new Error("No scratch Chrome executable is available."));
  const home = path.join(scratch, "chrome-home");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const args = scratchChromeLaunchArgs(scratch, url);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, HOME: home }
    });
    const fail = error => reject(error);
    child.once("error", fail);
    child.once("spawn", () => {
      child.off("error", fail);
      child.unref();
      const stop = () => { try { child.kill("SIGTERM"); } catch { /* already exited */ } };
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
      resolve();
    });
  });
}
