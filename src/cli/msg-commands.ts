import fs from "node:fs";
import { deriveCliIdentity, isOperatorShellIdentity } from "./identity.js";
import { readAllStdin, rejectTextWithStdin } from "./handoff.js";
import { attachFile } from "../attachments.js";
import { resolveDataDir } from "../config.js";
import { ProtocolError } from "../errors.js";
import {
  getStringOption,
  getStringOptions,
  hasOption,
  type ParsedCommand
} from "./parser.js";
import { printResult } from "./output.js";
import { briefTarget } from "./room-admin.js";
import {
  resolveAgentSelector,
  runEventStream
} from "./event-stream.js";
import { EVERYONE_SELECTORS, extractLeadingMentionSelectors, resolveChatRecipients } from "./chat-format.js";
import { resolveSessionForNotes } from "./session.js";
import type { Runtime } from "./runtime.js";
import { replyToRequest } from "./visitor-commands.js";

export async function handleMsgCommand(
  runtime: Runtime,
  parsed: ParsedCommand
): Promise<void> {
  const [subcommand, ...rest] = parsed.positionals;
  if (!subcommand) {
    throw new Error("Usage: tt msg <send|recv|read|reply|handoff> [...]. See `tt --help` for details.");
  }

  const subParsed: ParsedCommand = {
    name: `msg ${subcommand}`,
    positionals: rest,
    options: parsed.options
  };

  switch (subcommand) {
    case "send":
      await handleMsgSendCommand(runtime, subParsed);
      return;
    case "recv":
      await handleMsgRecvCommand(runtime, subParsed);
      return;
    case "read":
      await handleMsgReadCommand(runtime, subParsed);
      return;
    case "reply":
      await replyToRequest(runtime, subParsed, rest[0], rest.slice(1));
      return;
    case "handoff":
      await handOffRequest(runtime, subParsed);
      return;
    default:
      throw new Error(`Unknown msg subcommand: ${subcommand}`);
  }
}

export function parseReadSliceOptions(parsed: ParsedCommand): {
  raw: boolean;
  output: string | undefined;
  offset: number | undefined;
  limit: number | undefined;
} {
  const raw = hasOption(parsed, "raw");
  const json = hasOption(parsed, "json");
  const output = getStringOption(parsed, "output");
  if (hasOption(parsed, "output") && (!output || !output.trim())) {
    throw new ProtocolError("invalid_input", "--output requires a file path.");
  }
  if (raw && json) {
    throw new ProtocolError("invalid_input", "Cannot combine --raw and --json.");
  }
  if (raw && output) {
    throw new ProtocolError("invalid_input", "Cannot combine --raw and --output.");
  }
  const parseNonNegInt = (name: string): number | undefined => {
    if (!hasOption(parsed, name)) return undefined;
    const val = getStringOption(parsed, name);
    if (val === undefined || !/^-?\d+$/.test(val.trim())) {
      throw new ProtocolError("invalid_input", `--${name} must be an integer.`, { field: name });
    }
    const num = Number(val.trim());
    if (!Number.isSafeInteger(num)) {
      throw new ProtocolError("invalid_input", `--${name} must be a safe integer.`, { field: name });
    }
    return num;
  };
  return {
    raw,
    output,
    offset: parseNonNegInt("offset"),
    limit: parseNonNegInt("limit")
  };
}

export async function emitReadBodyResult<T extends { body: string; body_bytes: number; offset: number; next_offset: number | null; has_nul: boolean }>(
  parsed: ParsedCommand,
  result: T,
  opts: { raw: boolean; output?: string }
): Promise<void> {
  const bytes = Buffer.from(result.body, "utf8");
  if (opts.output) {
    // Open only after authorization & range validation have succeeded.
    // Exclusive create with mode 0600; never overwrites an existing file or symlink.
    const fd = fs.openSync(
      opts.output,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600
    );
    try {
      let written = 0;
      while (written < bytes.length) {
        written += fs.writeSync(fd, bytes, written, bytes.length - written);
      }
    } finally {
      fs.closeSync(fd);
    }
    const { body: _omitted, ...meta } = result;
    const summary = { ...meta, output: opts.output, written_bytes: bytes.length };
    printResult(parsed, summary, () =>
      `Wrote ${bytes.length} bytes to ${opts.output} (offset ${result.offset}/${result.body_bytes}${result.next_offset !== null ? `, next_offset ${result.next_offset}` : ", EOF"}).`
    );
    return;
  }
  if (opts.raw) {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        process.stdout.off("error", onError);
        reject(err);
      };
      process.stdout.once("error", onError);
      process.stdout.write(bytes, (err) => {
        process.stdout.off("error", onError);
        if (err) reject(err);
        else resolve();
      });
    });
    return;
  }
  printResult(parsed, result, () => result.body);
}

async function handleMsgReadCommand(
  runtime: Runtime,
  parsed: ParsedCommand
): Promise<void> {
  const [seqRaw, ...extra] = parsed.positionals;
  const roomSelector = getStringOption(parsed, "in");
  if (!seqRaw || extra.length > 0 || !roomSelector) {
    throw new Error(
      "Usage: tt msg read <seq> --in <room> [--raw | --json] [--output FILE] [--offset N] [--limit N]"
    );
  }
  if (!/^[1-9]\d*$/.test(seqRaw)) {
    throw new ProtocolError("invalid_input", "Event sequence must be a positive integer.", { field: "event_seq" });
  }
  const eventSeq = Number(seqRaw);
  const sliceOpts = parseReadSliceOptions(parsed);
  const identity = deriveCliIdentity(parsed);
  if (hasOption(parsed, "agent") && identity.agent_id.startsWith("human:") && !isOperatorShellIdentity(identity)) {
    throw new ProtocolError("operator_only", "Operator identity cannot be spoofed with --agent; run from an operator terminal.");
  }
  const room = briefTarget(runtime, parsed, roomSelector, true);
  const result = runtime.commands.readMessageBody(identity, {
    room_id: room.room_id,
    event_seq: eventSeq,
    ...(sliceOpts.offset !== undefined ? { offset: sliceOpts.offset } : {}),
    ...(sliceOpts.limit !== undefined ? { limit: sliceOpts.limit } : {})
  });
  await emitReadBodyResult(parsed, result, sliceOpts);
}

async function handleMsgSendCommand(
  runtime: Runtime,
  parsed: ParsedCommand
): Promise<void> {
  const usesRoomFlag = hasOption(parsed, "room");
  // Before resolving a session, which can join a room: a refused send writes nothing.
  rejectTextWithStdin(parsed, parsed.positionals.slice(usesRoomFlag ? 0 : 1),
    "For several recipients, join them with commas in one argument (for example tt msg send codex,grok --stdin).");
  const identity = deriveCliIdentity(parsed);
  const session = resolveSessionForNotes(runtime, parsed, identity);

  const recipientSelector = usesRoomFlag ? "room" : parsed.positionals[0];
  if (!recipientSelector) {
    throw new Error(
      "Usage: tt msg send <recipient[,recipient...]|room> <body...> [--interrupt] [--stdin] [--attach IMAGE]..."
    );
  }

  const bodyStart = usesRoomFlag ? 0 : 1;
  const positionalBody = parsed.positionals.slice(bodyStart).join(" ");
  const body =
    positionalBody.length > 0
      ? positionalBody
      : hasOption(parsed, "stdin")
        ? await readAllStdin()
        : "";
  if (hasOption(parsed, "attach") && getStringOptions(parsed, "attach").length === 0) {
    throw new Error("--attach needs an image file.");
  }
  const attachments = getStringOptions(parsed, "attach").map((file) => attachFile(file, { dataDir: resolveDataDir() }));
  if (body.length === 0 && attachments.length === 0) {
    throw new Error(
      "Message body is required (pass as a positional or use --stdin to read from stdin)."
    );
  }

  const resolves = getStringOption(parsed, "resolves");
  if (hasOption(parsed, "resolves") && !resolves) throw new Error("--resolves needs a blocker ID.");

  const recipients = resolveSendRecipients(runtime, identity, session.room_id, recipientSelector, body, resolves);
  const route =
    recipients.length === 0
      ? { to_agent_id: null }
      : recipients.length === 1
        ? { to_agent_id: recipients[0] }
        : { to_agent_ids: recipients };

  const result = await runtime.commands.sendMessageAndWake(identity, {
    room_id: session.room_id,
    body,
    ...route,
    resolves,
    delivery_hint: hasOption(parsed, "interrupt") ? "interrupt" : "normal",
    ...(attachments.length ? { attachments } : {})
  });

  printResult(parsed, result, () => {
    const target = recipients.length > 1 ? recipients.join(", ") : (recipients[0] ?? "room");
    const hint = hasOption(parsed, "interrupt") ? " interrupt" : "";
    const deliveryDetail = result.delivery_error
      ? [result.delivery_error, result.delivery_error_detail].filter(Boolean).join(" ")
      : result.delivery_state === "woken"
        ? `turn started${result.delivery_turn_id ? ` ${result.delivery_turn_id}` : ""}; awaiting ack`
        : result.delivery_state === "steered"
          ? `steering accepted${result.delivery_turn_id ? ` ${result.delivery_turn_id}` : ""}; awaiting ack`
          : "";
    const delivery = result.delivery_status
      ? ` Delivery to ${result.delivery_target ?? target}: ${result.delivery_status}${
          deliveryDetail ? ` (${deliveryDetail})` : ""
        }.`
      : "";
    if (result.resolves) return `${result.deduplicated ? "Already resolved" : "Resolved"} ${result.resolves} in message #${result.event_seq}.${delivery}${result.warning ? `\n${result.warning}` : ""}`;
    const passiveNote = result.passive_broadcast && result.hint ? ` (${result.hint})` : "";
    return `Sent${hint} message ${shortEventId(result.event_id)} to ${target}.${delivery}${passiveNote}`;
  });
}

function resolveSendRecipients(
  runtime: Runtime,
  identity: ReturnType<typeof deriveCliIdentity>,
  roomId: string,
  selector: string,
  body: string,
  resolves: string | undefined
): string[] {
  if (selector === "room") {
    if (resolves !== undefined) return [];
    const mentions = extractLeadingMentionSelectors(body);
    const names = mentions.filter((mention) => !EVERYONE_SELECTORS.includes(mention));
    if (names.length === 0) return [];
    const state = runtime.commands.getRoomState({
      room_id: roomId,
      agent_id: identity.agent_id,
      process_metadata: identity.process_metadata
    });
    const matched = new Set<string>();
    for (const name of names) {
      const resolved = resolveChatRecipients([name], state.members, identity.agent_id);
      if (!("error" in resolved)) {
        for (const id of resolved.agent_ids) matched.add(id);
        continue;
      }
      const lost = (state.lost_members ?? []).filter((member) =>
        member.agent_id !== identity.agent_id && member.agent_id.toLowerCase().startsWith(name));
      if (lost.length !== 1) {
        throw new ProtocolError("unknown_recipient", `${resolved.error} Wrap a literal @word in backticks.`);
      }
      matched.add(lost[0].agent_id);
    }
    return mentions.some((name) => EVERYONE_SELECTORS.includes(name)) ? [] : [...matched];
  }

  if (selector.includes(",")) {
    // A name may itself contain commas. Preserve the existing exact match
    // unless the whole selector is unknown.
    try {
      return [resolveAgentSelector(runtime, identity, roomId, selector)];
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== "unknown_recipient") throw error;
    }
  }
  const rawParts = selector.split(",");
  if (rawParts.some((part) => part.trim().length === 0)) {
    throw new Error(`Invalid recipient list: ${selector}. Separate agent selectors with commas, like claude,codex,grok.`);
  }
  const parts = rawParts.map((part) => part.trim());
  if (parts.length > 1 && parts.some((part) => part === "room")) {
    throw new Error("Cannot combine `room` with named recipients in one selector.");
  }
  const resolvedIds: string[] = [];
  for (const part of parts) {
    const id = resolveAgentSelector(runtime, identity, roomId, part);
    if (!resolvedIds.includes(id)) resolvedIds.push(id);
  }
  return resolvedIds;
}

async function handleMsgRecvCommand(
  runtime: Runtime,
  parsed: ParsedCommand
): Promise<void> {
  const identity = deriveCliIdentity(parsed);
  const session = resolveSessionForNotes(runtime, parsed, identity);

  await runEventStream(runtime, parsed, identity, session.room_id, {
    event_type: "message_sent",
    default_target: "self",
    force_tail_cursor: false
  });
}

function shortEventId(eventId: string): string {
  return eventId.slice(0, 8);
}

async function handOffRequest(runtime: Runtime, parsed: ParsedCommand): Promise<void> {
  const [requestId, ...extra] = parsed.positionals;
  const to = getStringOption(parsed, "to");
  if (!requestId || extra.length || !to) throw new Error("Usage: tt msg handoff <request-id> --to <agent>");
  const result = await runtime.commands.handOffRequest(deriveCliIdentity(parsed), { request_id: requestId, to });
  printResult(parsed, result, () => `Moved request ${result.request_id} from ${result.from_agent_id} to ${result.to_agent_id}.`);
}
