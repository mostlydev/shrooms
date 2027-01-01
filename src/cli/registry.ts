import { GC_USAGE, handleGcCommand } from "./gc.js";
import { ROOM_MOVE_USAGE } from "./room-move.js";
import { handlePark, PARK_USAGE, ROOM_DOWN_USAGE } from "./room-down.js";
import { ROOM_HANDOFF_USAGE, handleRoomHandoffCommand } from "./room-handoff-commands.js";
import { runOpencodeHookCommand } from "./opencode-hook.js";
import { runGrokInboxHookCommand } from "./grok-inbox-hook.js";
import { runCodexInboxHookCommand } from "./codex-inbox-hook.js";
import { runSessionHookCommand } from "./session-hook.js";
import { runAntigravityHookCommand } from "./antigravity-hook.js";
import { runAntigravitySidecarCommand } from "./antigravity-sidecar-cmd.js";
import { runInterruptHookCommand } from "./interrupt-hook.js";
import { DEP_USAGE, handleDependencyCommand, BLOCKER_USAGE, GOAL_USAGE, KEEPER_USAGE, briefTarget, handleBlockerCommand, handleGoalCommand, handleLiaisonCommand, handleKeeperCommand, handleRoomCommand } from "./room-admin.js";
import { handleInviteCommand, ROOM_INVITE_USAGE } from "./room-invite.js";
import { handleRolesCommand } from "./role-commands.js";
import { deriveCliIdentity } from "./identity.js";
import { printResult } from "./output.js";
import { runGuardCommand } from "./guardian.js";
import { handleChatCommand } from "./chat.js";
import { runChatLinkCommand } from "./chat-links.js";
import { runClaudeStopHookCommand } from "./claude-stop-hook.js";
import { runGrokSessionHookCommand } from "./grok-session-hook.js";
import {
  runInstallCommand,
  runPostInstallCommand,
  runSelfUpdateCommand,
  runUninstallCommand
} from "./install-commands.js";
import { handleInstructionsCommand } from "./instructions-commands.js";
import { handleMsgCommand } from "./msg-commands.js";
import { handleNotesCommand } from "./notes-commands.js";
import { handlePortalCommand, handlePortalSnapshot, PORTAL_USAGE } from "./portal-commands.js";
import { getStringOption, hasOption, type ParsedCommand } from "./parser.js";
import {
  handleEventsCommand,
  handleHealthCommand,
  handleJoinCommand,
  handleKickCommand,
  handleLeaveCommand,
  handleListCommand,
  handleStateCommand,
  handleWhoAmICommand
} from "./room-commands.js";
import type { Runtime } from "./runtime.js";
import { handleSetCommand, SET_STATUS_USAGE, SET_USAGE } from "./room-sets.js";
import { handleUpCommand, UP_USAGE } from "./up.js";
import { handleServerCommand, SERVER_USAGE } from "./server-commands.js";
import {
  handleAssignCommand,
  handlePassCommand,
  handleReleaseCommand,
  handleStandbyCommand,
  handleTakeCommand,
  handleWaitCommand
} from "./turn-commands.js";

export interface CommandContext {
  parsed: ParsedCommand;
  runtime?: Runtime;
  cliEntryUrl: string;
}

export interface CommandEntry {
  name: string;
  aliases?: string[];
  deprecatedAliases?: string[];
  needsRuntime: boolean;
  startupMaintenance: boolean;
  internal: boolean;
  usage: string;
  description: string;
  handler: (context: CommandContext) => void | Promise<void>;
}

/** How help groups the public commands: managing rooms, taking turns inside one, and setup. */
export const HELP_GROUPS = [
  { title: "Manage rooms",
    commands: ["chat", "up", "down", "archive", "restore", "move", "invite", "set", "room", "list", "snapshot", "portal", "roles", "liaison", "server", "keeper", "handoff", "goal", "blocker", "dep", "kick"] },
  { title: "Inside a room (the talking stick)",
    commands: ["join", "leave", "wait", "standby", "park", "try", "take", "release", "pass", "assign", "msg", "ack", "notes",
      "state", "health", "events"] },
  { title: "Setup", commands: ["install", "uninstall", "update", "prompt", "instructions", "whoami", "gc"] }
] as const;

export function helpGroups(): Array<{ title: string; usages: string[] }> {
  return HELP_GROUPS.map((group) => ({
    title: group.title,
    usages: group.commands.flatMap((name) => {
      const entry = COMMAND_REGISTRY.find((candidate) => candidate.name === name && !candidate.internal);
      return entry ? [entry.usage] : [];
    })
  }));
}

export const COMMAND_REGISTRY: CommandEntry[] = [
  {
    name: "gc", needsRuntime: false, startupMaintenance: false, internal: false,
    usage: GC_USAGE, description: "Preview or reclaim stale profile data and legacy backups.",
    handler: ({ parsed }) => handleGcCommand(parsed)
  },
  {
    name: "opencode-hook", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt opencode-hook <start|end|delivery>", description: "Bridge a native OpenCode conversation.",
    handler: ({ parsed }) => runOpencodeHookCommand(parsed.positionals[0])
  },
  {
    name: "antigravity-hook", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt antigravity-hook <SessionStart|PreInvocation|Stop>", description: "Deliver room events inside an Antigravity conversation.",
    handler: ({ parsed }) => runAntigravityHookCommand(parsed.positionals[0])
  },
  {
    name: "antigravity-sidecar", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt antigravity-sidecar", description: "Run the Antigravity Desktop sidecar bridge for registered keeper chats.",
    handler: () => runAntigravitySidecarCommand()
  },
  {
    name: "codex-inbox-hook", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt codex-inbox-hook", description: "Deliver unread room events at Codex turn end or hint about a keeper inbox after a tool.",
    handler: () => runCodexInboxHookCommand()
  },
  {
    name: "session-hook", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt session-hook <claude|codex|grok>", description: "Track exact harness session lifecycle.",
    handler: ({ parsed }) => runSessionHookCommand(parsed.positionals[0])
  },
  {
    name: "interrupt-hook", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt interrupt-hook claude", description: "Stop a turn the operator interrupted from tt chat.",
    handler: ({ parsed }) => runInterruptHookCommand(parsed.positionals[0])
  },
  {
    name: "grok-inbox-hook", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt grok-inbox-hook", description: "Deliver pending room events inside an active Grok session.",
    handler: () => runGrokInboxHookCommand()
  },
  {
    name: "chat-link", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt chat-link", description: "Acknowledge a pinned chat message Ctrl-clicked in Herdr.",
    handler: () => runChatLinkCommand()
  },
  {
    name: "ack", needsRuntime: true, startupMaintenance: false, internal: false,
    usage: "tt ack <delivery-token> [--json]",
    description: "Acknowledge native event delivery without claiming the stick.",
    handler: async ({ parsed, runtime }) => {
      const token = parsed.positionals[0];
      if (!token) throw new Error("Usage: tt ack <delivery-token> [--json]");
      const identity = deriveCliIdentity(parsed);
      const result = runtime!.commands.acknowledgeNativeDelivery(identity, token);
      await runtime!.commands.clearAcknowledgedKeeperBatch(identity, token);
      printResult(parsed, result, () => result.status);
    }
  },
  {
    name: "guard",
    needsRuntime: false,
    startupMaintenance: false,
    internal: true,
    usage: "tt guard ...",
    description: "Run an internal lease heartbeat guardian.",
    handler: ({ parsed }) => runGuardCommand(parsed)
  },
  {
    name: "claude-stop-hook",
    needsRuntime: false,
    startupMaintenance: false,
    internal: true,
    usage: "tt claude-stop-hook",
    description: "Warn a stopping Claude Code session that still holds the stick.",
    handler: () => runClaudeStopHookCommand()
  },
  {
    name: "grok-session-hook",
    needsRuntime: false,
    startupMaintenance: false,
    internal: true,
    usage: "tt grok-session-hook",
    description: "Record Grok hook session context for identity resolution.",
    handler: () => runGrokSessionHookCommand()
  },
  {
    name: "post-install", needsRuntime: false, startupMaintenance: false, internal: true,
    usage: "tt post-install --bin-dir DIR",
    description: "Finish a standalone install: link current, re-point managed skills, report an npm copy.",
    handler: ({ parsed }) => runPostInstallCommand(getStringOption(parsed, "bin-dir"))
  },
  {
    name: "up",
    needsRuntime: true,
    startupMaintenance: false,
    internal: false,
    usage: UP_USAGE,
    description: "Launch agents and a chat console in Herdr or tmux, or supervised headless workers with --headless (--print previews).",
    handler: ({ parsed, runtime }) => handleUpCommand(runtime!, parsed)
  },
  {
    name: "install",
    needsRuntime: false,
    startupMaintenance: false,
    internal: false,
    usage: "tt install <harness...|herdr> | --all [--print] [--copy] [--link] [--replace] [--no-guard]",
    description: "Install or explicitly replace the Talking Stick skill.",
    handler: ({ parsed, cliEntryUrl }) => runInstallCommand(parsed, cliEntryUrl)
  },
  {
    name: "uninstall",
    needsRuntime: false,
    startupMaintenance: false,
    internal: false,
    usage: "tt uninstall <harness...|agents|herdr> | --all | --shared [--print]",
    description: "Remove the Talking Stick skill.",
    handler: ({ parsed }) => runUninstallCommand(parsed)
  },
  {
    name: "update",
    deprecatedAliases: ["self-update"],
    needsRuntime: false,
    startupMaintenance: false,
    internal: false,
    usage: "tt update [--print] [--manager npm|pnpm|yarn|bun]",
    description: "Update the installed shrooms app.",
    handler: ({ parsed, cliEntryUrl }) => runSelfUpdateCommand(parsed, cliEntryUrl)
  },
  {
    name: "prompt",
    needsRuntime: false,
    startupMaintenance: false,
    internal: false,
    usage: "tt prompt [--format FORMAT] [--json] | tt prompt init <zsh|bash|fish>",
    description: "Print this folder's room for a shell prompt (#room members ▸holder !blockers @unread), or the shell setup line. Read-only; prints nothing outside a room.",
    handler: async ({ parsed }) => {
      const { runPromptCommand } = await import("../prompt/main.js");
      const format = getStringOption(parsed, "format");
      process.exitCode = runPromptCommand([...parsed.positionals, ...(hasOption(parsed, "json") ? ["--json"] : []),
        ...(format !== undefined ? ["--format", format] : [])]);
    }
  },
  {
    name: "instructions",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt instructions [show|edit|update|reset] [--harness NAME] [--scope SCOPE] [--replace]",
    description: "Show, edit, safely update, or reset collaboration instructions.",
    handler: ({ runtime, parsed }) => handleInstructionsCommand(parsed, runtime)
  },
  {
    name: "whoami",
    needsRuntime: false,
    startupMaintenance: true,
    internal: false,
    usage: "tt whoami [--explain]",
    description: "Show the CLI identity that would be used.",
    handler: ({ parsed }) => handleWhoAmICommand(parsed)
  },
  {
    name: "list",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt list [path]",
    description: "List the rooms whose scope covers a path, most specific first.",
    handler: ({ runtime, parsed }) => handleListCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "roles",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt roles [show] | set <agent|harness> <roles|none|clear> | default <harness> <roles|none|clear> [--in ROOM]",
    description: "Show or assign room roles; agents whose role changes are told.",
    handler: ({ runtime, parsed }) => handleRolesCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "invite",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: ROOM_INVITE_USAGE,
    description: "Add one harness to a running room (pane inside Herdr or tmux, headless outside). Also available as tt room invite.",
    handler: ({ runtime, parsed }) =>
      handleInviteCommand(requireRuntime(runtime), parsed, () => briefTarget(requireRuntime(runtime), parsed, undefined))
  },
  {
    name: "down",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: ROOM_DOWN_USAGE,
    description: "Ask members to park, then shut down a room. Also available as tt room down.",
    handler: ({ runtime, parsed }) => handleRoomCommand(requireRuntime(runtime), {
      ...parsed, positionals: ["down", ...parsed.positionals]
    })
  },
  ...(["archive", "restore"] as const).map(name => ({
    name,
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: `tt ${name} <room>${name === "archive" ? " [--confirm TOKEN]" : ""}`,
    description: name === "archive" ? "Close and archive a room without deleting its history." : "Restore an archived room.",
    handler: ({ runtime, parsed }: CommandContext) => handleRoomCommand(requireRuntime(runtime), {
      ...parsed, positionals: [name, ...parsed.positionals]
    })
  })),
  {
    name: "move",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: ROOM_MOVE_USAGE,
    description: "Move the current room to another checkout. Also available as tt room move.",
    handler: ({ runtime, parsed }) => handleRoomCommand(requireRuntime(runtime), {
      ...parsed, positionals: ["move", ...parsed.positionals]
    })
  },
  {
    name: "set",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: SET_USAGE,
    description: "List, inspect, or remove saved room sets (remove deletes only the saved definition).",
    handler: ({ runtime, parsed }) => handleSetCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "room",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt room create [path] [--name NAME] | ensure <path> [--name NAME] | list [path] [--all|--archived] | archive <room> [--confirm TOKEN] | restore <room> | detach <room> <agent_id> [--confirm TOKEN] | brief [room] [--limit N] [--before SEQ] | ask <room> --to <agents|room> <body> [--stdin] [--request-key KEY] | send <room> --resolves ID <text> | replies <request-id> [--after SEQ] [--limit N] [--timeout S] | adopt [path] [--name NAME] | remove [room] [--confirm TOKEN]\n" + ROOM_INVITE_USAGE + " (also tt room invite)\n" + ROOM_DOWN_USAGE + " (also tt room down)",
    description: "Declare, list, adopt, or remove rooms inside a repository (remove closes a room and deletes its history; detach removes a foreign-hosted member from one room without stopping its owner-room worker). ensure returns the declaring directory as pin for launchers to set TT_ROOM=<pin>. list --all shows every room on this host with live or lost members, open goals, or open blockers; brief shows what one room is doing, without joining it; ask puts a question to its agents and replies reads their answers.",
    handler: ({ runtime, parsed }) => handleRoomCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "server",
    needsRuntime: false,
    startupMaintenance: false,
    internal: false,
    usage: SERVER_USAGE,
    description: "Manage optional headless workers (preview). Start and manage workers from a terminal or harness. The server denies any permission prompts it receives.",
    handler: ({ parsed }) => handleServerCommand(parsed)
  },
  {
    name: "join",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt join [path] [--in ROOM] [--force-new]",
    description: "Join the room for a workspace path.",
    handler: ({ runtime, parsed }) => handleJoinCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "leave",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt leave [path]",
    description: "Leave this agent's room membership.",
    handler: ({ runtime, parsed }) => handleLeaveCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "kick",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt kick <agent_id> [path] [--reason TEXT] [--force | --stop [--print | --confirm TOKEN | --stop-shared TOKEN]]",
    description: "Remove a member. Use --force for a live member, or --stop to also stop the exact process, pane, session or server worker. Preview with --stop --print.",
    handler: ({ runtime, parsed }) => handleKickCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "state",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt state [path] [--all]",
    description: "Show compact room state.",
    handler: ({ runtime, parsed }) => handleStateCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "health",
    aliases: ["status"],
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt health [path] [--verbose|--all]\n" + SET_STATUS_USAGE,
    description: "Show a concise room health action card. With a saved set, show every room in it (stick, members, goals, blockers, headless workers) without joining or opening anything.",
    handler: ({ runtime, parsed }) => handleHealthCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "snapshot", needsRuntime: false, startupMaintenance: false, internal: false,
    usage: "tt snapshot --json",
    description: "Read the host-wide room, keeper and worker model without changing the profile.",
    handler: ({ parsed }) => handlePortalSnapshot(parsed)
  },
  {
    name: "portal", needsRuntime: false, startupMaintenance: false, internal: false,
    usage: PORTAL_USAGE,
    description: "Run the local loopback web portal for a built-in theme (read-only API and live stream). Operator shell only.",
    handler: ({ parsed }) => handlePortalCommand(parsed)
  },
  {
    name: "events",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt events [path] [--all] [--after N] [--limit N] [--wait|--follow] [--event TYPE[,TYPE]] [--target self|any|agent]\n" +
      "tt events --read --after N --json\n" +
      "tt events --all --follow --json [--after N] [--limit N] [--timeout DURATION]",
    description: "Show or follow room events for audit/debug and legacy receive loops.",
    handler: ({ runtime, parsed }) => handleEventsCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "msg",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt msg <send|recv|read|reply|handoff> [...]",
    description: "Send, receive, or read exact message bodies on a room's event stream; reply answers a visitor's question.",
    handler: ({ runtime, parsed }) => handleMsgCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "wait",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt wait [path] [--timeout 110s] [--park|--claim] [--after N]",
    description: "Long-poll for ownership and room events using the saved cursor.",
    handler: ({ runtime, parsed, cliEntryUrl }) =>
      handleWaitCommand(requireRuntime(runtime), parsed, false, cliEntryUrl)
  },
  {
    name: "park", needsRuntime: true, startupMaintenance: false, internal: false,
    usage: PARK_USAGE, description: "Report work and Git state for an active room shutdown.",
    handler: ({ runtime, parsed }) => handlePark(runtime!, parsed, () => briefTarget(runtime!, parsed, undefined))
  },
  {
    name: "standby",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt standby [path] [--wake cmux|manual]",
    description: "Park without a listener and register an optional wake endpoint.",
    handler: ({ runtime, parsed }) =>
      handleStandbyCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "try",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt try [path] [--park|--claim] [--after N]",
    description: "Check turn and event availability without waiting.",
    handler: ({ runtime, parsed, cliEntryUrl }) =>
      handleWaitCommand(requireRuntime(runtime), parsed, true, cliEntryUrl)
  },
  {
    name: "take",
    aliases: ["takeover"],
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt take [path] [--reason TEXT] [--operator-requested]",
    description: "Take the stick when takeover or operator override is allowed.",
    handler: ({ runtime, parsed, cliEntryUrl }) =>
      handleTakeCommand(requireRuntime(runtime), parsed, cliEntryUrl)
  },
  {
    name: "release",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt release [path] (--status TEXT --next-action TEXT | --stdin)",
    description: "Release the stick to the normal sequence.",
    handler: ({ runtime, parsed }) => handleReleaseCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "pass",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt pass [path] (--status TEXT --next-action TEXT | --stdin)",
    description: "Pass this turn, normally via release.",
    handler: ({ runtime, parsed }) => handlePassCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "assign",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt assign <target|next> [path] (--status TEXT --next-action TEXT | --stdin)",
    description: "Assign the next turn to a specific active member.",
    handler: ({ runtime, parsed }) => handleAssignCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "chat",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt chat [path] [--in ROOM] [--history N] [--events] [--fullscreen] [--mouse|--no-mouse] [--theme lantern|tide|dusk]",
    description: "Open an operator chat console for a room's agents.",
    handler: ({ runtime, parsed }) => handleChatCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "handoff", needsRuntime: true, startupMaintenance: false, internal: false,
    usage: ROOM_HANDOFF_USAGE,
    description: "Hand the room to whoever comes next with shared context and each member's story.",
    handler: ({ parsed, runtime }) => handleRoomHandoffCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "keeper", needsRuntime: true, startupMaintenance: false, internal: false,
    usage: KEEPER_USAGE,
    description: "List, register or unregister native keeper inboxes, or designate one for a room's blockers and goal outcomes.",
    handler: ({ parsed, runtime }) => handleKeeperCommand(runtime!, parsed)
  },
  {
    name: "dep", needsRuntime: true, startupMaintenance: false, internal: false,
    usage: DEP_USAGE,
    description: "Request, clarify, or verify a dependency between local keepers.",
    handler: ({ parsed, runtime }) => handleDependencyCommand(runtime!, parsed)
  },
  {
    name: "goal", needsRuntime: true, startupMaintenance: false, internal: false,
    usage: GOAL_USAGE,
    description: "Set a room or set goal, read its brief and rollup, or close it with evidence.",
    handler: ({ parsed, runtime }) => handleGoalCommand(runtime!, parsed)
  },
  {
    name: "liaison",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt liaison set <agent> | clear [--in ROOM]",
    description: "Pin or clear the one member who answers a room-wide question from outside.",
    handler: ({ runtime, parsed }) => handleLiaisonCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "blocker",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: BLOCKER_USAGE,
    description: "Raise, list, confirm, or withdraw a room blocker. Close it explicitly with a resolution message.",
    handler: ({ runtime, parsed }) => handleBlockerCommand(requireRuntime(runtime), parsed)
  },
  {
    name: "notes",
    needsRuntime: true,
    startupMaintenance: true,
    internal: false,
    usage: "tt notes <add|list> [...]",
    description: "Add or list non-owner notes.",
    handler: ({ runtime, parsed }) => handleNotesCommand(requireRuntime(runtime), parsed)
  }
];

export function getCommand(name: string): CommandEntry | undefined {
  return COMMAND_REGISTRY.find(
    (command) =>
      command.name === name ||
      command.aliases?.includes(name) ||
      command.deprecatedAliases?.includes(name)
  );
}

function requireRuntime(runtime: Runtime | undefined): Runtime {
  if (!runtime) {
    throw new Error("Internal CLI error: command requires a runtime.");
  }
  return runtime;
}
