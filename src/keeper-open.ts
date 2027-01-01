import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ProtocolError } from "./errors.js";

// Starting a keeper from outside its session. Only a keeper's own session may
// register its inbox, so the most another process can do is open a new desktop
// session with the registration line typed in, ready for the operator's Enter.
// Every part of the link is built here from a checked alias and one fixed
// folder; nothing a caller supplies reaches the launcher.

const execFileAsync = promisify(execFile);

export const KEEPER_OPEN_HARNESSES = ["claude", "codex", "antigravity"] as const;
export type KeeperOpenHarness = (typeof KEEPER_OPEN_HARNESSES)[number];

const HARNESS_TITLES: Record<KeeperOpenHarness, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity Desktop"
};

/** The same shape the service accepts when the session registers. */
const ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function keeperOpenAlias(value: string): string {
  const alias = value.trim().toLowerCase();
  if (!ALIAS_PATTERN.test(alias)) {
    throw new ProtocolError("invalid_input", "Choose a keeper alias of up to 48 letters, digits, underscores or hyphens.");
  }
  return alias;
}

export function keeperOpenHarness(value: string | undefined): KeeperOpenHarness {
  const harness = (value ?? "claude").trim().toLowerCase();
  if (harness === "agy" || harness === "antigravity") {
    return "antigravity";
  }
  if (!(KEEPER_OPEN_HARNESSES as readonly string[]).includes(harness)) {
    throw new ProtocolError("invalid_input", `Choose one of ${KEEPER_OPEN_HARNESSES.join(", ")} for --harness.`);
  }
  return harness as KeeperOpenHarness;
}

/**
 * The apps a new keeper can start in, for a menu.
 */
export function keeperOpenChoices(platform: NodeJS.Platform = process.platform) {
  const pasted = platform === "darwin" ? {} : { effect: "Shows a line to paste" };
  return [
    { args: { harness: "claude" }, label: "Claude desktop", enabled: true, reason: null as string | null, ...pasted },
    { args: { harness: "codex" }, label: "Codex desktop", enabled: true, reason: null as string | null, ...pasted },
    { args: { harness: "antigravity" }, label: "Antigravity Desktop", enabled: true, reason: null as string | null, effect: "Shows a line to paste" }
  ];
}

/** One folder for every keeper session: outside the rooms data and, checked by the caller, outside every room. */
export function keepersFolder(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".local", "share", "rooms-keepers");
}

export function keeperOpenLine(alias: string): string {
  return `Use the rooms-keeper skill. Run: rooms keeper register ${keeperOpenAlias(alias)}`;
}

/**
 * The line the server sends a keeper it runs. A restricted keeper is allowed
 * the bare command only, so the line asks for exactly that: a chained or
 * path-qualified variant would be declined and leave it unregistered.
 */
export function keeperServerLine(alias: string): string {
  const command = `rooms keeper register ${keeperOpenAlias(alias)}`;
  return `Use the rooms-keeper skill. Run this one command exactly as written, on its own, with nothing added before or after it: ${command}`;
}

/** The name a server-run keeper's remote entry carries in the harness's own session list. */
export function keeperRemoteTitle(alias: string): string {
  return `keeper ${alias}`;
}

export function keeperOpenUrl(harness: KeeperOpenHarness, alias: string, folder: string): string {
  if (harness === "antigravity") return "";
  const line = encodeURIComponent(keeperOpenLine(alias));
  const dir = encodeURIComponent(folder);
  return harness === "claude"
    ? `claude://code/new?folder=${dir}&q=${line}`
    : `codex://new?path=${dir}&prompt=${line}`;
}

export type KeeperOpenPlan = {
  alias: string;
  harness: KeeperOpenHarness;
  app: string;
  folder: string;
  line: string;
  url: string;
};

function within(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Checks the name and the folder and builds the link. `aliasTaken` and
 * `roomCovers` read live state, so a name in use or a folder some room
 * covers is refused before anything is opened.
 */
export function planKeeperOpen(input: {
  alias: string;
  harness?: string;
  dataDir: string;
  homeDir?: string;
  aliasTaken: (alias: string) => boolean;
  roomCovers: (folder: string) => boolean;
}): KeeperOpenPlan {
  const alias = keeperOpenAlias(input.alias);
  const harness = keeperOpenHarness(input.harness);
  if (input.aliasTaken(alias)) {
    throw new ProtocolError("keeper_alias_in_use",
      `A keeper inbox named ${alias} is already registered. Choose another name, or remove it with rooms keeper unregister ${alias}.`);
  }
  const folder = keepersFolder(input.homeDir);
  if (within(path.resolve(input.dataDir), folder) || within(folder, path.resolve(input.dataDir))) {
    throw new ProtocolError("invalid_input", `The keepers folder ${folder} overlaps the rooms data folder. A keeper session cannot start there.`);
  }
  if (input.roomCovers(folder)) {
    throw new ProtocolError("invalid_input", `The keepers folder ${folder} is inside a room. A keeper cannot sit in a room; remove that room first.`);
  }
  return { alias, harness, app: HARNESS_TITLES[harness], folder, line: keeperOpenLine(alias), url: keeperOpenUrl(harness, alias, folder) };
}

export type KeeperOpenOutcome = { opened: true } | { opened: false; reason: string };
export type KeeperLinkOpener = (url: string) => Promise<void>;

/** A launcher that does not answer is given up on, and the caller shows the line to paste. */
const OPEN_TIMEOUT_MS = 10_000;
const systemOpener: KeeperLinkOpener = async url => {
  await execFileAsync("/usr/bin/open", [url], { timeout: OPEN_TIMEOUT_MS });
};

/**
 * Opens the planned link in the desktop app. Desktop links are a macOS
 * facility here; anywhere else, and whenever the launcher fails, the caller
 * shows the line to paste instead.
 */
export async function openKeeperSession(plan: KeeperOpenPlan, options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  open?: KeeperLinkOpener;
  consoleUid?: () => number | undefined;
} = {}): Promise<KeeperOpenOutcome> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (plan.harness === "antigravity") {
    return { opened: false, reason: "Antigravity Desktop opens dedicated keeper chats manually" };
  }
  if (env.TT_DISABLE_KEEPER_OPEN === "1") return { opened: false, reason: "disabled by TT_DISABLE_KEEPER_OPEN" };
  // A rehearsal answers as if the app had opened and launches nothing.
  if (env.TT_KEEPER_OPEN_REHEARSAL === "1") return { opened: true };
  if (platform !== "darwin") return { opened: false, reason: `opening a desktop session is unsupported on ${platform}` };
  if (env.SSH_CONNECTION || env.SSH_TTY) return { opened: false, reason: "over SSH" };
  let consoleUid: number | undefined;
  try {
    consoleUid = (options.consoleUid ?? (() => fs.statSync("/dev/console").uid))();
  } catch {
    return { opened: false, reason: "could not verify a local macOS desktop session" };
  }
  if (!consoleUid || consoleUid !== process.getuid?.()) {
    return { opened: false, reason: "no local macOS desktop session for this user" };
  }
  try {
    // A link or a file under the folder's name could put the session somewhere else, such as inside a room.
    const existing = fs.lstatSync(plan.folder, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
      return { opened: false, reason: `${plan.folder} is not a plain folder` };
    }
    if (!existing) fs.mkdirSync(plan.folder, { recursive: true, mode: 0o700 });
  } catch (error) {
    return { opened: false, reason: `could not create ${plan.folder}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    await (options.open ?? systemOpener)(plan.url);
    return { opened: true };
  } catch {
    return { opened: false, reason: `the ${plan.app} desktop app did not accept the link` };
  }
}

/** What to tell the operator after an attempt, for CLI text and the portal alike. */
export function keeperOpenLines(plan: KeeperOpenPlan, outcome: KeeperOpenOutcome): string[] {
  if (outcome.opened) {
    return [
      `Opened a new ${plan.app} session for keeper ${plan.alias}. Press Enter there to register it.`,
      `Then check rooms keeper list, and designate it with rooms keeper set ${plan.alias} --in <room>.`
    ];
  }
  if (plan.harness === "antigravity") {
    return [
      `To register an Antigravity Desktop keeper (${plan.alias}):`,
      "1. Run `rooms keeper setup-antigravity` once, then enable Shrooms Keeper in Antigravity Desktop > Automations.",
      "2. Open a dedicated Antigravity Desktop chat outside any room and paste this line:",
      `  ${plan.line}`,
      "3. Complete the one-time verification code sent to that chat, then designate it with `rooms keeper set " + plan.alias + " --in <room>`."
    ];
  }
  return [
    `Could not open a ${plan.app} session (${outcome.reason}).`,
    "Start a session outside every room and paste this line:",
    `  ${plan.line}`
  ];
}
