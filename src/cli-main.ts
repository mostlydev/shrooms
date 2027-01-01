import { CanopyUnauthorized } from "./canopy.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isProtocolError } from "./index.js";
import { hasOption, parseCommand } from "./cli/parser.js";
import { printCommandHelp, printHelp, shouldUseJson } from "./cli/output.js";
import { getCommand, helpGroups } from "./cli/registry.js";
import { invokedCommandName } from "./cli/invoked-name.js";
import { createRuntime } from "./cli/runtime.js";
import { followHostEvents, isHostEventFollow } from "./cli/portal-commands.js";
import { runStartupMaintenance } from "./cli/startup-maintenance.js";
import { isStandalone, standaloneRoot } from "./standalone-mode.js";
import { holdRunningBuild } from "./installed-build.js";
import { detectInstallSource, isPackageManager, resolveCurrentBinaryPath, STANDALONE_MIGRATION_NOTICE } from "./self-update.js";
import { runStartupUpdate } from "./cli/startup-update.js";
import { profileNoticeAllowed } from "./profile-notices.js";
import { runningInsideHarness } from "./identity.js";
import { stdinConflictError } from "./cli/stdin-conflict.js";

export { checkGuardianLiveness } from "./cli/guardian.js";
export { parseHandoffJson } from "./cli/handoff.js";
export {
  COORDINATION_PROMPT,
  formatRelativeTime,
  prepareJsonResult,
  shouldUseJson,
  withCoordinationPrompt
} from "./cli/output.js";
export {
  shouldAutoSyncInstalledSkills
} from "./cli/startup-maintenance.js";

// Guardians and installed links start the program again through its entry file, not this module.
const CLI_ENTRY_URL = new URL(import.meta.url.endsWith(".ts") ? "./cli.ts" : "./cli.js", import.meta.url).href;

const RENAMED_COMMANDS: Readonly<Record<string, string>> = {
  overseer: "keeper",
  supervisor: "server"
};

function renamedCommandError(name: string): Error {
  const replacement = RENAMED_COMMANDS[name];
  return new Error(`\`${name}\` was renamed to \`${replacement}\`. Use \`${invokedCommandName()} ${replacement}\` instead.`);
}

export async function runCli(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseCommand(argv);

  if (!parsed.name && hasOption(parsed, "version")) {
    const version = packageVersion();
    process.stdout.write(shouldUseJson(parsed) ? `${JSON.stringify({ version })}\n` : `${invokedCommandName()} ${version}\n`);
    return;
  }

  if (parsed.name && parsed.name in RENAMED_COMMANDS) {
    throw renamedCommandError(parsed.name);
  }

  if (!parsed.name || parsed.name === "help" || hasOption(parsed, "help")) {
    const targetName = parsed.name === "help" ? parsed.positionals[0] : parsed.name;
    if (targetName && targetName in RENAMED_COMMANDS) {
      throw renamedCommandError(targetName);
    }
    const command = targetName ? getCommand(targetName) : undefined;
    if (command) {
      printCommandHelp(command);
    } else {
      printHelp(helpGroups(), shouldUseJson(parsed) ? undefined : helpNotice());
    }
    return;
  }

  // A shell prompt runs this on every Enter: no startup update, maintenance,
  // notices, or runtime. The fast paths are prompt/entry.js and the binary.
  if (parsed.name === "prompt") {
    const { runPromptCommand } = await import("./prompt/main.js");
    process.exitCode = runPromptCommand(argv.slice(argv.indexOf("prompt") + 1));
    return;
  }

  holdRunningBuild();
  const command = getCommand(parsed.name);
  if (!command) {
    throw new Error(`Unknown command: ${parsed.name}. Run ${invokedCommandName()} --help for the commands.`);
  }

  // Before startup maintenance, the runtime or any room lookup: a refused body conflict
  // must not read stdin or write anything.
  const stdinConflict = stdinConflictError(command.name, parsed);
  if (stdinConflict) throw stdinConflict;

  // GC owns its profile access. Startup maintenance can write even before a
  // command opens a runtime, including when this invocation is a dry run.
  if (command.name === "gc") {
    await command.handler({ parsed, cliEntryUrl: CLI_ENTRY_URL });
    return;
  }

  // The portal's read surfaces must never migrate, pulse presence or flush a wake.
  if (command.name === "snapshot" || command.name === "portal") {
    await command.handler({ parsed, cliEntryUrl: CLI_ENTRY_URL });
    return;
  }
  if (isHostEventFollow(parsed)) {
    await followHostEvents(parsed);
    return;
  }

  // The outbound bridge must never run worker maintenance or flush room wakes.
  if (command.name === "keeper" && parsed.positionals[0] === "canopy") {
    const runtime = createRuntime();
    try { await command.handler({ parsed, runtime, cliEntryUrl: CLI_ENTRY_URL }); }
    finally { runtime.close(); }
    return;
  }

  // Pure read-only Desktop setup check: runs before startup updates, worker service
  // upgrades, skill sync, or DB creation/migration.
  if (command.name === "keeper" && parsed.positionals[0] === "setup-antigravity" && hasOption(parsed, "check")) {
    const { handleAntigravitySetupCheck } = await import("./cli/room-admin.js");
    await handleAntigravitySetupCheck(parsed);
    return;
  }

  // Pure read-only message/keeper body retrieval and catch-up: never create
  // rooms.sqlite, run migrations, startup maintenance, or flush unrelated wakes.
  const isReadOnlyMessageRead =
    (command.name === "msg" && parsed.positionals[0] === "read") ||
    (command.name === "keeper" && parsed.positionals[0] === "read");
  if (isReadOnlyMessageRead) {
    const { createInboxReader } = await import("./cli/runtime.js");
    const { resolveDatabasePath } = await import("./db.js");
    const { ProtocolError } = await import("./errors.js");
    const fs = await import("node:fs");
    const dbPath = resolveDatabasePath();
    try {
      fs.statSync(dbPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw command.name === "keeper"
          ? new ProtocolError("request_not_found", "No keeper message is available to this session.")
          : new ProtocolError("room_not_found", "No room database exists in this profile.");
      }
      // Let createInboxReader surface EACCES/EPERM via wrapAntigravitySandboxError.
    }
    const runtime = createInboxReader();
    try { await command.handler({ parsed, runtime, cliEntryUrl: CLI_ENTRY_URL }); }
    finally { runtime.close(); }
    return;
  }

  // Catch-up must also work against an existing Desktop profile before an
  // upgrade. No migration, startup maintenance, or unrelated wake flush.
  if (command.name === "keeper" && (parsed.positionals[0] === "inbox" || parsed.positionals[0] === "notice")) {
    const { createInboxReader } = await import("./cli/runtime.js");
    // Manual review is a single transaction, never a reason to flush unrelated wakes.
    const runtime = parsed.positionals[0] === "notice" && hasOption(parsed, "mark-reviewed")
      ? createRuntime() : createInboxReader();
    try { await command.handler({ parsed, runtime, cliEntryUrl: CLI_ENTRY_URL }); }
    finally { runtime.close(); }
    return;
  }

  const lifecyclePreview = hasOption(parsed, "print") &&
    (["down", "move"].includes(command.name) ||
      (command.name === "room" && ["down", "move"].includes(parsed.positionals[0])));
  if (await runStartupUpdate(parsed)) return;
  if (!lifecyclePreview && !hasOption(parsed, "print") && command.needsRuntime) {
    const { upgradeWorkerService } = await import("./cli/server-commands.js");
    upgradeWorkerService();
  }
  if (!lifecyclePreview) await runStartupMaintenance(parsed, CLI_ENTRY_URL);

  if (!command.needsRuntime) {
    await command.handler({ parsed, cliEntryUrl: CLI_ENTRY_URL });
    return;
  }

  const runtime = createRuntime();
  try {
    await command.handler({ parsed, runtime, cliEntryUrl: CLI_ENTRY_URL });
    // After the command's own output, so a notice never mixes into it.
    if (!lifecyclePreview && profileNoticeAllowed({ json: shouldUseJson(parsed), stdoutTTY: Boolean(process.stdout.isTTY),
      stderrTTY: Boolean(process.stderr.isTTY), internal: command.internal, command: command.name,
      insideHarness: () => runningInsideHarness() })) {
      try {
        for (const text of runtime.commands.claimProfileNotices()) process.stderr.write(`\n${text}\n`);
      } catch { /* A notice must never fail the command it follows. */ }
    }
  } finally {
    try { if (!lifecyclePreview) await runtime.commands.flushWakes(); } finally { runtime.close(); }
  }
}

// A standalone release keeps package.json beside the binary; a Node install
// has it one level above dist/.
function packageVersion(): string {
  const root = isStandalone() ? standaloneRoot() : path.resolve(path.dirname(fileURLToPath(CLI_ENTRY_URL)), "..");
  try {
    const version = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

// Package-manager installs point humans at the standalone binary.
function helpNotice(): string | undefined {
  if (isStandalone()) return undefined;
  const source = detectInstallSource({ binaryPath: resolveCurrentBinaryPath(CLI_ENTRY_URL) });
  return isPackageManager(source) ? STANDALONE_MIGRATION_NOTICE : undefined;
}

// Runs the CLI and turns any error into the stderr payload and exit code
// shared by the Node script and the standalone binary.
export async function runCliMain(argv = process.argv.slice(2)): Promise<void> {
  await runCli(argv).catch((error) => {
    const parsed = parseCommand(argv);
    if (shouldUseJson(parsed)) {
      const payload = isProtocolError(error)
        ? error.toJSON()
        : {
            error: "cli_error",
            message: error instanceof Error ? error.message : String(error)
          };
      process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const message = isProtocolError(error)
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
      process.stderr.write(`${message}\n`);
    }
    process.exit(error instanceof CanopyUnauthorized ? 78 : 1);
  });
}
