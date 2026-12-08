// Chrome launched under a scratch HOME asks macOS for "Chrome Safe Storage"
// in a login keychain that is not there. SecurityAgent then shows
// "Keychain Not Found". --use-mock-keychain skips that lookup on macOS.
// --password-store=basic is the Linux counterpart and is harmless beside it.
// The profile directory is always under the scratch tree, never the real
// Chrome profile.
import fs from "node:fs";
import path from "node:path";

export const CHROME_SCRATCH_ARGS = "--use-mock-keychain,--password-store=basic";

export function scratchChromeProfile(scratch) {
  const dir = path.join(scratch, "chrome-profile");
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** agent-browser arguments every scratch Chrome launch must include. */
export function agentBrowserScratchArgs(scratch) {
  return ["--args", CHROME_SCRATCH_ARGS, "--profile", scratchChromeProfile(scratch)];
}
