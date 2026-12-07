import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { resolveDataDir } from "../config.js";
import { ProtocolError } from "../errors.js";
import { runningInsideHarness } from "../identity.js";
import { PORTAL_API, readPortalProfile, readPortalSnapshot } from "../portal-model.js";
import { createPortalServer } from "../portal/server.js";
import { isPortalStartMessage, PORTAL_CHILD_ENV, runPortalSupervisor, type PortalChildMessage, type PortalRestartReply } from "../portal/supervisor.js";
import { isStandalone } from "../standalone-mode.js";
import {
  discoverBuiltinThemes,
  discoverSwitchableBuiltinThemes,
  formatThemeSummary,
  readLastPortalTheme,
  resolveBuiltinThemeByName,
  saveLastPortalTheme,
  type LoadedPortalTheme
} from "../portal/theme.js";
import { printResult } from "./output.js";
import { getStringOption, hasOption, parseOptionalInteger, parseWaitTimeout, type ParsedCommand } from "./parser.js";

const execFileAsync = promisify(execFile);
const POLL_MS = 250;

export const PORTAL_USAGE =
  "rooms portal [--theme NAME] [--port N] [--no-open] | rooms portal --themes | rooms portal [--theme NAME] --print";

/** The theme used when none was chosen or remembered: orrery, then basic, then any built-in theme. */
const DEFAULT_THEME_ORDER = ["orrery", "basic"];

const PORTAL_ALLOWED_FLAGS = new Set(["theme", "themes", "port", "print", "no-open", "json", "text"]);

/** A path, room override or selector keeps the existing room-scoped follower. */
export function isHostEventFollow(parsed: ParsedCommand): boolean {
  return parsed.name === "events" && hasOption(parsed, "all") && hasOption(parsed, "follow") &&
    hasOption(parsed, "json") && parsed.positionals.length === 0 &&
    !["in", "path", "wait", "from", "target", "event"].some(key => hasOption(parsed, key));
}

export function handlePortalSnapshot(parsed: ParsedCommand): void {
  if (parsed.positionals.length || !hasOption(parsed, "json")) {
    throw new Error("Usage: tt snapshot --json");
  }
  process.stdout.write(JSON.stringify(readPortalSnapshot(), null, 2) + "\n");
}

function selectPortalTheme(dataDir: string, explicitName: string | undefined): LoadedPortalTheme {
  if (explicitName !== undefined) {
    return resolveBuiltinThemeByName(explicitName);
  }
  const remembered = readLastPortalTheme(dataDir);
  if (remembered && remembered !== "lens") {
    try {
      return resolveBuiltinThemeByName(remembered);
    } catch {
      // Fall back to default built-in theme if a previously saved name is no longer present.
    }
  }
  const themes = discoverBuiltinThemes();
  const preferred = DEFAULT_THEME_ORDER.map(name => themes.find(theme => theme.manifest.name === name)).find(Boolean) ?? themes[0];
  if (!preferred) {
    throw new Error("No built-in portal themes were found in this installation.");
  }
  return preferred;
}

async function openLaunchFileInBrowser(
  launchFilePath: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ opened: true } | { opened: false; reason: string }> {
  if (env.TT_DISABLE_PORTAL_OPEN === "1") {
    return { opened: false, reason: "disabled by TT_DISABLE_PORTAL_OPEN" };
  }
  if (env.SSH_CONNECTION || env.SSH_TTY) {
    return { opened: false, reason: "over SSH" };
  }

  let opener: string;
  if (process.platform === "darwin") {
    try {
      const consoleUid = fs.statSync("/dev/console").uid;
      if (!consoleUid || consoleUid !== process.getuid?.()) {
        return { opened: false, reason: "no local macOS desktop session for this user" };
      }
    } catch {
      return { opened: false, reason: "could not verify local macOS desktop session" };
    }
    opener = "/usr/bin/open";
  } else if (process.platform === "linux") {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      return { opened: false, reason: "no local X11 or Wayland display" };
    }
    opener = "xdg-open";
  } else {
    return { opened: false, reason: `automatic browser open is unsupported on ${process.platform}` };
  }

  try {
    await execFileAsync(opener, [launchFilePath], { env });
    return { opened: true };
  } catch (error) {
    return {
      opened: false,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

/** Attach the receiver before sending the message that can produce a reply. */
function waitForPortalParent<T>(signal: AbortSignal, accepts: (value: unknown) => value is T,
  notify: PortalChildMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      process.off("message", onMessage);
      signal.removeEventListener("abort", abort);
    };
    const fail = (error: Error) => { finish(); reject(error); };
    const abort = () => fail(new Error("The portal is shutting down."));
    const onMessage = (message: unknown) => {
      if (accepts(message)) { finish(); resolve(message); }
    };
    process.on("message", onMessage);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted || !process.connected) { abort(); return; }
    try { process.send!(notify, error => { if (error) fail(error); }); }
    catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  });
}

function isPortalRestartReply(value: unknown): value is PortalRestartReply {
  if (!value || typeof value !== "object") return false;
  const reply = value as Partial<{ type: string; ok: boolean; message: string }>;
  return reply.type === "restart-result" && (reply.ok === true || (reply.ok === false && typeof reply.message === "string"));
}

function isPortalActivation(value: unknown): value is { type: "activate" } {
  return !!value && typeof value === "object" && (value as { type?: unknown }).type === "activate";
}

export async function handlePortalCommand(parsed: ParsedCommand): Promise<void> {
  if (parsed.positionals.length > 0) {
    throw new Error(`Usage: ${PORTAL_USAGE}`);
  }
  for (const [flag] of parsed.options) {
    if (!PORTAL_ALLOWED_FLAGS.has(flag)) {
      throw new Error(`Unknown option --${flag}. Usage: ${PORTAL_USAGE}`);
    }
  }

  const dataDir = resolveDataDir();
  const listThemes = hasOption(parsed, "themes");
  const printOnly = hasOption(parsed, "print");
  const noOpen = hasOption(parsed, "no-open");

  if (parsed.options.get("theme") === true) {
    throw new Error("--theme requires a theme name.");
  }
  const explicitTheme = getStringOption(parsed, "theme");

  if (listThemes) {
    if (explicitTheme !== undefined || parsed.options.has("port") || printOnly || noOpen) {
      throw new Error(`Usage: ${PORTAL_USAGE}`);
    }
    const themes = discoverBuiltinThemes();
    const remembered = readLastPortalTheme(dataDir);
    const payload = {
      themes: themes.map(theme => ({
        name: theme.manifest.name,
        title: theme.manifest.title,
        api: theme.manifest.api,
        data: theme.manifest.uses.data,
        actions: theme.manifest.uses.actions
      })),
      remembered
    };
    printResult(parsed, payload, () => {
      if (themes.length === 0) return "No built-in portal themes found.";
      return themes
        .map(theme => {
          const marker = theme.manifest.name === remembered ? " (last used)" : "";
          return `${theme.manifest.name} — ${theme.manifest.title}${marker} (api v${theme.manifest.api}, data: ${theme.manifest.uses.data.join(", ") || "none"})`;
        })
        .join("\n");
    });
    return;
  }

  const theme = selectPortalTheme(dataDir, explicitTheme);
  const switchableThemes = discoverSwitchableBuiltinThemes();
  const switchableNames = switchableThemes.map(item => item.manifest.name);

  if (printOnly) {
    const showsSwitchable = switchableNames.length >= 2 && switchableNames.includes(theme.manifest.name);
    printResult(
      parsed,
      showsSwitchable ? { theme: theme.manifest, switchable: switchableNames } : { theme: theme.manifest },
      () => formatThemeSummary(theme, showsSwitchable ? switchableNames : [])
    );
    return;
  }

  if (runningInsideHarness()) {
    throw new Error("Run rooms portal from an operator shell, not inside an agent session.");
  }

  const port = parseOptionalInteger(parsed, "port");
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error("Use a port from 1 to 65535 for --port.");
  }

  if (explicitTheme !== undefined) {
    saveLastPortalTheme(dataDir, theme.manifest.name);
  }

  // Under a parent that can start the portal again, this process serves on the port and token the parent keeps.
  const supervised = process.env[PORTAL_CHILD_ENV] === "1" && typeof process.send === "function";
  // The compiled binary runs the portal in one process, as before: it has no restart yet.
  if (!supervised && process.env.TT_PORTAL_NO_RESTART !== "1" && !isStandalone() && process.argv[1]) {
    // The parent holds the terminal, the port and the session token; the portal itself runs as its child.
    const command = [process.execPath, ...process.execArgv, process.argv[1]];
    const open = noOpen ? ["--no-open"] : [];
    process.exitCode = await runPortalSupervisor({
      command,
      firstArgs: ["portal", ...(explicitTheme !== undefined ? ["--theme", theme.manifest.name] : []), ...open],
      // After a restart the page is already open, and the theme is whichever was last chosen there.
      restartArgs: ["portal", "--no-open"],
      port: port ?? 0
    });
    return;
  }

  const stop = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const abort = () => stop.abort();
  for (const signal of signals) process.on(signal, abort);
  // Register before the first await. If IPC is already gone, never bind.
  if (supervised) {
    process.once("disconnect", abort);
    if (!process.connected) abort();
  }

  let handle: Awaited<ReturnType<typeof createPortalServer>> | undefined;
  let preparingRestart = false;
  try {
    const start = supervised ? await waitForPortalParent(stop.signal, isPortalStartMessage, { type: "ready" }) : null;
    if (stop.signal.aborted) return;
    handle = await createPortalServer({
      dataDir,
      theme,
      themes: switchableThemes,
      port: start?.staged ? 0 : start?.port || (port ?? 0),
      ...(start ? {
        token: start.token,
        resumed: start.resumed,
        staged: start.staged,
        restart: async (build: string) => {
          if (preparingRestart) throw new ProtocolError("portal_restart_in_progress", "A portal restart is already in progress.");
          preparingRestart = true;
          try {
            const result = await waitForPortalParent(stop.signal, isPortalRestartReply, { type: "restart", build });
            if (!result.ok) throw new ProtocolError("portal_restart_failed", result.message);
            // Let the HTTP action reply reach the page before we drop the old listener.
            setTimeout(abort, 200).unref();
          } catch (error) {
            preparingRestart = false;
            throw error;
          }
        }
      } : {})
    });
    if (stop.signal.aborted) return;
    if (start?.staged) {
      await waitForPortalParent(stop.signal, isPortalActivation, { type: "staged", build: handle.build.id });
      if (stop.signal.aborted) return;
      await handle.activate(start.port);
      if (stop.signal.aborted) return;
    }
    if (supervised && process.connected) {
      const listening: PortalChildMessage = { type: "listening", port: handle.port };
      process.send!(listening, error => { if (error) abort(); });
    }

    if (start?.resumed) {
      process.stdout.write(`Portal restarted on ${handle.build.label} (${handle.theme}), still on ${handle.url}\n`);
    } else {
      process.stdout.write(`Portal (${theme.manifest.name}) listening on ${handle.url}\n`);
      if (noOpen) {
        process.stdout.write(`Open this private launch file within 60s: ${handle.launchFilePath}\n`);
      } else {
        const outcome = await openLaunchFileInBrowser(handle.launchFilePath);
        if (outcome.opened) {
          process.stdout.write("Opened in browser.\n");
        } else {
          process.stdout.write(`Browser not opened (${outcome.reason}). Open this private launch file within 60s: ${handle.launchFilePath}\n`);
        }
      }
      process.stdout.write("Press Ctrl+C to stop.\n");
    }

    await new Promise<void>(resolve => {
      if (stop.signal.aborted) {
        resolve();
        return;
      }
      stop.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    try { await handle?.close(); }
    finally {
      for (const signal of signals) process.off(signal, abort);
      if (supervised) {
        process.off("disconnect", abort);
        if (process.connected) process.disconnect?.();
      }
    }
  }
}

export async function followHostEvents(parsed: ParsedCommand): Promise<void> {
  const dataDir = resolveDataDir();
  const limit = parseOptionalInteger(parsed, "limit") ?? 100;
  const timeout = parseWaitTimeout(parsed);
  let cursor = parseOptionalInteger(parsed, "after") ??
    readPortalProfile(dataDir, service => service?.getHostEventCursor() ?? 0);
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new Error("Use a non-negative safe integer for --after and a batch size from 1 to 500 for --limit.");
  }
  if (timeout !== undefined && !Number.isSafeInteger(timeout)) throw new Error("Invalid --timeout.");
  let idleSince = Date.now();
  const stop = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const abort = () => stop.abort();
  for (const signal of signals) process.once(signal, abort);
  try {
    while (!stop.signal.aborted) {
      const events = readPortalProfile(dataDir, service => service?.getHostEvents({ after_event_seq: cursor, limit }) ?? []);
      for (const event of events) {
        if (stop.signal.aborted) break;
        const line = JSON.stringify({ api: PORTAL_API, rev: event.event_seq, event }) + "\n";
        if (!process.stdout.write(line)) await once(process.stdout, "drain", { signal: stop.signal });
        cursor = event.event_seq;
        idleSince = Date.now();
      }
      if (events.length === limit) continue;
      const remaining = timeout === undefined ? POLL_MS : Math.min(POLL_MS, timeout - (Date.now() - idleSince));
      if (remaining <= 0) break;
      await delay(remaining, undefined, { signal: stop.signal });
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    for (const signal of signals) process.off(signal, abort);
  }
}
