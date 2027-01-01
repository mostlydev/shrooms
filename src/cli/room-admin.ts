import { buildAntigravitySidecarManifest, inspectAntigravityKeeperSetup, installAntigravitySidecarManifest, sendAntigravityRegistrationChallenge } from "../antigravity-sidecar.js";
import { bridgeConfig, CanopyUnavailable } from "../canopy.js";
import { staleKeeperHint } from "./keeper-guidance.js";
import { changeRoomArchive } from "../room-archive.js";
import { heldDeliveryLabel, heldDeliveryRemedy } from "../held-delivery.js";
import { resolveDataDir } from "../config.js";
import { bringWorkerRoomUp, downRoomRecoveryCommand } from "../server/down-room-recovery.js";
import { readServerSnapshot, withHeldDeliveries } from "../server/snapshot.js";
import { compactOpenItems, reconfirmLabel } from "./open-summary.js";
import { formatRoomHandoffHeader } from "./room-handoff-view.js";
import { ProtocolError } from "../errors.js";
import { detectVisitorReturnAddress } from "../native-wake.js";
import { requestKeeperApproval, type ApprovalPrompter } from "../keeper-approval.js";
import { approveRoomKeeper, approveSetKeeper, describeSetKeeperOutcome, fulfillKeeperApproval } from "./keeper-approval.js";
import { setKeeperLines } from "./set-status.js";
import { handleRoomClose, handleRoomDetach } from "./room-close.js";
import { handleRoomMove, ROOM_MOVE_USAGE } from "./room-move.js";
import { formatRoomDown, handleRoomDown, ROOM_DOWN_USAGE } from "./room-down.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOM_DECLARATION_FILE, insideNestedRepository, isWithinOrSame, readDeclaration, resolveContextPath } from "../path-resolution.js";
import { HUMAN_CHAT_SESSION_KIND } from "../types.js";
import type { KeeperInboxDeliveryGaps, LostMember, OverdueBlockerSummary, PathRoom, RoomActivity, RoomBlocker, RoomBlockerEvent, RoomGoal, RoomGoalEvent, RoomMember, RoomKeeperSummary, SetGoalWithRollup } from "../types.js";
import { formatOverdueBlockerSummaryLine } from "../keeper-overdue-blockers.js";
import { isSetGoalId } from "../room-sets.js";
import { setGoalRollupLabel } from "./set-status.js";
import { describeLossCause, describeLossCauseShort, isDormant } from "../lost-member.js";
import { formatRelativeTime, printResult } from "./output.js";
import { getStringOption, hasOption, parseOptionalInteger, parseWaitTimeout, type ParsedCommand } from "./parser.js";
import { resolveRoomSelector, roomShortName, selectedRoom } from "./room-selector.js";
import type { Runtime } from "./runtime.js";
import { deriveCliIdentity, isKnownHarnessCliEnv, isOperatorShellIdentity } from "./identity.js";
import { runningInsideHarness } from "../identity.js";
import { keeperOpenLines, openKeeperSession, planKeeperOpen } from "../keeper-open.js";
import { keeperRenameLines, keeperRenameNoticeLine, renameKeeper, tellRenamedKeeper } from "../keeper-rename.js";
import { signInServerKeeper, listServerKeepers, restartServerKeeper, serverKeeperLine, setServerKeeperRemoteControl, startServerKeeper, stopServerKeeper, type ServerKeeper } from "../keeper-server.js";
import { readAllStdin, rejectTextWithStdin } from "./handoff.js";
import { emitReadBodyResult, parseReadSliceOptions } from "./msg-commands.js";
import { askRoom, readReplies } from "./visitor-commands.js";
import { sanitizeChatText } from "./chat-format.js";
import { keeperListLines } from "./keeper-picker.js";
import { handleInviteCommand, ROOM_INVITE_USAGE } from "./room-invite.js";

// `tt room create|list|adopt|remove`. Declarations are files in the checkout;
// the database row for a declared room appears on its first join.
export function handleRoomCommand(
  runtime: Runtime,
  parsed: ParsedCommand,
  deps: { insideHarness: () => boolean } = { insideHarness: () => runningInsideHarness() !== null }
): void | Promise<void> {
  const [action, target, ...rest] = parsed.positionals;
  switch (action) {
    case "ask":
      if (hasOption(parsed, "resolves")) throw new Error("Use tt room send <room> --resolves <id> to answer a blocker.");
      if (!target) throw new Error("Usage: tt room ask <room> --to <agent[,agent]|room> <body...> [--stdin] [--request-key KEY]");
      return askRoom(runtime, parsed, briefTarget(runtime, parsed, target), rest);
    case "replies": return readReplies(runtime, parsed, target);
    case "send": return sendResolution(runtime, parsed, target, rest);
    case "create": return createRoom(runtime, parsed, target);
    case "ensure": return ensureRoom(runtime, parsed, target);
    case "list": {
      if (hasOption(parsed, "archived")) {
        const rooms = runtime.commands.listRooms({ read_only: true, include_archived: true }).rooms
          .filter(room => room.archived_at).map(room => ({ ...room, name: roomShortName(room) }));
        return printResult(parsed, { rooms }, () => rooms.length ? rooms.map(room =>
          `#${room.name} · archived · ${room.canonical_path} · ${room.room_id}`).join("\n") : "No archived rooms.");
      }
      return hasOption(parsed, "all") ? listHostRooms(runtime, parsed) : listRooms(runtime, parsed, target);
    }
    case "archive":
    case "remove": return handleRoomClose(runtime, parsed, action, target, rest);
    case "detach": return handleRoomDetach(runtime, parsed, target, rest);
    case "restore": {
      if (!target || rest.length || hasOption(parsed, "agent")) throw new Error(`Usage: tt room ${action} <room> (no --agent)`);
      const rooms = runtime.commands.listRooms({ read_only: true, include_archived: true }).rooms;
      const room = resolveRoomSelector(rooms, target);
      const result = changeRoomArchive(runtime.commands, resolveDataDir(), deriveCliIdentity(parsed), {
        room_id: room.room_id, archived: false });
      return printResult(parsed, result, () => `Restored ${roomShortName(room)}.`);
    }
    case "move": return handleRoomMove(runtime, parsed, target, () => briefTarget(runtime, parsed, undefined, true));
    case "up": {
      if (!target || rest.length || hasOption(parsed, "agent")) throw new Error("Usage: tt room up <held-worker> (no --agent)");
      const actor = deriveCliIdentity(parsed);
      return bringWorkerRoomUp(runtime.commands, resolveDataDir(), {
        worker_id: target, actor: actor.agent_id, process_metadata: actor.process_metadata
      }).then(result => printResult(parsed, result, () => `Room reopened. Same-session restart queued for ${result.worker_id}.`));
    }
    case "down": return handleRoomDown(runtime, parsed, () => briefTarget(runtime, parsed, target, hasOption(parsed, "print")));
    case "brief": return briefRoom(runtime, parsed, target, deps);
    case "adopt": return adoptRoom(runtime, parsed, target);
    case "invite":
      return handleInviteCommand(
        runtime,
        { ...parsed, positionals: parsed.positionals.slice(1) },
        () => briefTarget(runtime, parsed, undefined)
      );
    case "idle-wait": {
      const reason = [target, ...rest].filter(Boolean).join(" ").trim();
      const episodeKey = getStringOption(parsed, "episode")?.trim() ?? "";
      const goalsRaw = getStringOption(parsed, "goals")?.trim() ?? "";
      const blockersRaw = getStringOption(parsed, "blockers")?.trim() ?? "";
      if (!reason || !episodeKey || !goalsRaw || !blockersRaw) {
        throw new Error("Usage: tt room idle-wait --episode <key> --goals <G1,...> --blockers <B1,...> <reason...> [--in ROOM] [--json]");
      }
      const room = briefTarget(runtime, parsed, undefined);
      const result = runtime.commands.recordRoomIdleWait(deriveCliIdentity(parsed), {
        room_id: room.room_id,
        episode_key: episodeKey,
        goal_ids: goalsRaw.split(","),
        blocker_ids: blockersRaw.split(","),
        reason
      });
      return printResult(
        parsed,
        result,
        () => `Recorded idle-wait disposition for ${result.open_goal_ids.join(", ")} awaiting ${result.open_blocker_ids.join(", ")} (episode ${result.episode_key}): ${result.reason}`
      );
    }
    default:
      throw new Error(`Usage: tt room create [path] [--name NAME] | ensure <path> [--name NAME] | list [path] [--all|--archived] | archive <room> [--confirm TOKEN] | restore <room> | brief [room] [--limit N] [--before SEQ] | ask <room> --to <agents|room> <body> | send <room> --resolves <id> <body> | replies <request-id> [--timeout S] | idle-wait --episode <key> --goals <G1,...> --blockers <B1,...> <reason...> [--in ROOM] | adopt [path] | remove [room] [--confirm TOKEN] | invite <harness> [--in ROOM] [--headless|--pane] [--model M] [--restricted] [--print]\n${ROOM_INVITE_USAGE}\n${ROOM_DOWN_USAGE}\nUsage: tt room up <held-worker>\n${ROOM_MOVE_USAGE}`);
  }
}

async function readRoomText(parsed: ParsedCommand, parts: string[]): Promise<string> {
  rejectTextWithStdin(parsed, parts);
  return parts.length ? parts.join(" ") : hasOption(parsed, "stdin") ? readAllStdin() : "";
}

async function sendResolution(runtime: Runtime, parsed: ParsedCommand, target: string | undefined, rest: string[]): Promise<void> {
  const resolves = getStringOption(parsed, "resolves");
  if (!target || !resolves) throw new Error("Usage: tt room send <room> --resolves <id> <text...> [--stdin]");
  const room = briefTarget(runtime, parsed, target);
  const result = await runtime.commands.sendMessageAndWake(deriveCliIdentity(parsed), {
    room_id: room.room_id, body: await readRoomText(parsed, rest), resolves
  });
  printResult(parsed, result, () => `${result.deduplicated ? "Already resolved" : "Resolved"} ${result.resolves} in message #${result.event_seq}.${result.warning ? `\n${result.warning}` : ""}`);
}

export const KEEPER_USAGE = [
  "tt keeper canopy binding <alias> | rebind <private-config> <old-inbox> | sync <private-config> [--follow] | inbox <alias> | artifact <alias> <seq> <id> --json | reply|reply-file <alias> <seq> --stdin",
  "tt keeper notice <event-seq> [--mark-reviewed <fingerprint>] (registered session only)",
  "tt keeper read <message-seq> [--raw | --json] [--output FILE] [--offset N] [--limit N] (registered session or operator)",
  "tt keeper inbox [--limit 1..100] [--timeout 0..60s] [--json] (registered session only)",
  "tt keeper list | register <alias> | unregister <alias> | rename <alias> <new-alias>",
  "tt keeper start <alias> [--harness claude|codex] [--model <id>] [--restricted|--full] [--no-remote] | sign-in <alias> (private Codex, macOS only) | stop <alias> | restart <alias> | remote <alias> on|off",
  "tt keeper open <alias> [--harness claude|codex|antigravity] [--print]",
  "tt keeper setup-antigravity [--check] [--print] [--json]",
  "tt keeper set <alias> [--in ROOM] | show [--in ROOM] | clear [--in ROOM]",
  "tt keeper set <alias> --set SET | show --set SET | clear --set SET"
].join("\n");

function formatKeeper(inbox: RoomKeeperSummary | null): string {
  if (!inbox) return "No keeper designated.";
  const process = inbox.reachable
    ? "process live"
    : inbox.delivery_state === "not_enabled"
      ? "not enabled"
      : inbox.delivery_state === "catch_up_only"
        ? "catch-up only"
        : "process unverified";
  const recoverable = inbox.recoverable_failed ?? 0;
  const manual = inbox.manual_failed ?? 0;
  const legacy = inbox.legacy_failed ?? 0;
  const inFlight = inbox.in_flight_unknown ?? 0;
  const overdue = inbox.overdue_blockers ?? 0;
  const breakdown = [
    recoverable > 0 ? `${recoverable} recoverable` : "",
    manual > 0 ? `${manual} manual review${legacy > 0 ? ` (${legacy} pre-upgrade)` : ""}` : "",
    inFlight > 0 ? `${inFlight} in-flight` : "",
    overdue > 0 ? `${overdue} overdue ${overdue === 1 ? "blocker" : "blockers"}` : ""
  ].filter(Boolean);
  const detailBits = [
    ...breakdown,
    (recoverable > 0 || manual > 0) && inbox.failed_error ? `latest: ${sanitizeChatText(inbox.failed_error)}` : ""
  ].filter(Boolean);
  const detail = detailBits.length ? ` (${detailBits.join("; ")})` : "";
  const guidance = manual > 0 || inFlight > 0 || overdue > 0 ? " · check /blockers, /goals, or tt room brief / tt events" : "";
  return `Keeper ${inbox.alias} (${sanitizeChatText(inbox.agent_id)}, ${process}, ${inbox.transport}) · ${inbox.pending} pending · ${inbox.unconfirmed} unconfirmed · ${inbox.failed} failed${detail}${guidance}`;
}

function formatKeeperOverdueBlockers(items: OverdueBlockerSummary[]): string[] {
  const lines = [
    `Overdue open blockers remain (not all clear): ${items.length} ${items.length === 1 ? "decision" : "decisions"}.`
  ];
  for (const item of items) {
    lines.push(`  ${sanitizeChatText(formatOverdueBlockerSummaryLine(item, true))}`);
  }
  lines.push("Resolve, withdraw, or record an explicit wait (`tt blocker wait B<N> --until <duration> --asked-operator \"<reason>\" --in <room>`) only after asking the operator.");
  return lines;
}

function formatKeeperDeliveryGaps(gaps: KeeperInboxDeliveryGaps): string[] {
  const parts = [
    gaps.pending_notices ? `${gaps.pending_notices} pending ${gaps.pending_notices === 1 ? "notice" : "notices"}` : "",
    gaps.recoverable_failed_notices ? `${gaps.recoverable_failed_notices} recoverable failed ${gaps.recoverable_failed_notices === 1 ? "notice" : "notices"}` : "",
    gaps.manual_failed_notices ? `${gaps.manual_failed_notices} manual-only failed ${gaps.manual_failed_notices === 1 ? "notice" : "notices"}` : "",
    gaps.in_flight_notices ? `${gaps.in_flight_notices} in-flight/unknown ${gaps.in_flight_notices === 1 ? "notice" : "notices"}` : "",
    gaps.pending_replies ? `${gaps.pending_replies} pending ${gaps.pending_replies === 1 ? "reply" : "replies"}` : "",
    gaps.recoverable_failed_replies ? `${gaps.recoverable_failed_replies} recoverable failed ${gaps.recoverable_failed_replies === 1 ? "reply" : "replies"}` : "",
    gaps.manual_failed_replies ? `${gaps.manual_failed_replies} manual-only failed ${gaps.manual_failed_replies === 1 ? "reply" : "replies"}` : "",
    gaps.in_flight_replies ? `${gaps.in_flight_replies} in-flight/unknown ${gaps.in_flight_replies === 1 ? "reply" : "replies"}` : ""
  ].filter(Boolean);
  const manual = gaps.manual_failed_notices + gaps.manual_failed_replies;
  const legacy = gaps.legacy_failed_notices + gaps.legacy_failed_replies;
  const inFlight = gaps.in_flight_notices + gaps.in_flight_replies;
  const notes = [
    manual > 0
      ? `${manual} manual-only failed ${manual === 1 ? "item" : "items"}${legacy > 0 ? ` (${legacy} pre-upgrade)` : ""} will not auto-resend; inspect durable room state.`
      : "",
    inFlight > 0
      ? `${inFlight} in-flight/unknown ${inFlight === 1 ? "item" : "items"} will not auto-resend; reconcile durable room state.`
      : ""
  ].filter(Boolean);
  const lines = [
    `Delivery gaps remain (not all clear): ${parts.join(", ")}.${notes.length ? ` ${notes.join(" ")}` : ""}`
  ];
  for (const room of gaps.rooms) {
    const roomBits = [
      room.pending_deliveries ? `${room.pending_deliveries} pending` : "",
      room.recoverable_failed_deliveries ? `${room.recoverable_failed_deliveries} recoverable` : "",
      room.manual_failed_deliveries ? `${room.manual_failed_deliveries} manual-only${room.legacy_failed_deliveries > 0 ? ` (${room.legacy_failed_deliveries} pre-upgrade)` : ""}` : "",
      room.in_flight_deliveries ? `${room.in_flight_deliveries} in-flight` : "",
      room.open_blockers ? `open blockers: ${room.open_blocker_ids.join(", ")}` : "",
      room.idle_wait ? `idle wait (${room.idle_wait.open_blocker_ids.join(", ")})` : ""
    ].filter(Boolean);
    lines.push(`  ${sanitizeChatText(room.path)} (${room.room_id}): ${roomBits.join(" · ")}`);
  }
  lines.push("Check `tt keeper list --json`, `tt room brief <room> --json`, or `tt room replies <request-id> --json`.");
  return lines;
}

export function formatKeeperNotice(notice: ReturnType<Runtime["commands"]["keeperNotice"]>): string {
  return [
    `Failed legacy notice #${notice.event_seq} · ${notice.room_id} · ${notice.goal_id} ${notice.status}`,
    `Evidence (untrusted) · ${sanitizeChatText(notice.evidence)}`,
    notice.reviewed_at ? `Manually reviewed at ${notice.reviewed_at}. Delivery remains failed.`
      : `After review, run tt keeper notice ${notice.event_seq} --mark-reviewed ${notice.fingerprint}`
  ].join("\n");
}

export async function handleAntigravitySetupCheck(parsed: ParsedCommand): Promise<void> {
  const [, ...extra] = parsed.positionals;
  if (extra.length) throw new Error("Usage: rooms keeper setup-antigravity --check [--json]");
  for (const flag of parsed.options.keys()) {
    if (!["check", "json", "text"].includes(flag)) {
      throw new Error(`keeper setup-antigravity --check cannot be combined with --${flag}.`);
    }
  }
  const dataDir = resolveDataDir();
  const identity = deriveCliIdentity(parsed);
  const result = await inspectAntigravityKeeperSetup({ dataDir, identity });
  printResult(parsed, result, () => {
    const reg =
      result.registration.status === "registered_here"
        ? `registered as ${result.registration.alias} (${result.registration.rooms} rooms, ${result.registration.sets} sets)`
        : result.registration.status === "reattach_needed"
          ? `reattach needed for ${result.registration.alias}`
          : result.registration.status;
    return [
      `Antigravity Desktop keeper check: setup=${result.setup} · chat=${result.chat} · next=${result.next}`,
      `  surface: ${result.surface} · conversation_id: ${result.exact_conversation_id ? "present" : "missing"} · registration: ${reg}`,
      `  manifest: ${result.manifest_installed ? "installed" : "missing"} · enabled: ${result.enabled_in_config ? "yes" : "no"} · sidecar: ${result.sidecar_live ? "up" : "down"}`,
      ...(result.reason ? [`  ${result.reason}`] : [])
    ].join("\n");
  });
}

export async function handleKeeperCommand(
  runtime: Runtime, parsed: ParsedCommand, prompt: ApprovalPrompter = requestKeeperApproval
): Promise<void> {
  const [action, alias, ...rest] = parsed.positionals;
  if (action === "read") {
    if (!alias || rest.length > 0 || !/^[1-9]\d*$/.test(alias)) {
      throw new Error("Usage: tt keeper read <message-seq> [--raw | --json] [--output FILE] [--offset N] [--limit N]");
    }
    if (hasOption(parsed, "agent")) {
      throw new Error("A private keeper read requires the registered session or operator shell, without --agent.");
    }
    const sliceOpts = parseReadSliceOptions(parsed);
    const identity = deriveCliIdentity(parsed);
    const result = runtime.commands.readKeeperConversationMessage(identity, {
      seq: Number(alias),
      ...(sliceOpts.offset !== undefined ? { offset: sliceOpts.offset } : {}),
      ...(sliceOpts.limit !== undefined ? { limit: sliceOpts.limit } : {})
    });
    await emitReadBodyResult(parsed, result, sliceOpts);
    return;
  }
  if (action === "canopy") {
    const identity = deriveCliIdentity(parsed);
    const [target, seq] = rest;
    const replying = alias === "reply" || alias === "reply-file";
    const operator = alias === "binding" || alias === "sync" || alias === "rebind";
    const allowed = ["json", "text", ...(alias === "sync" ? ["follow"] : replying ? ["stdin"] : [])];
    if (!target || rest.length !== (alias === "artifact" ? 3 : replying || alias === "rebind" ? 2 : 1) ||
        [...parsed.options.keys()].some(key => !allowed.includes(key))) throw new Error(KEEPER_USAGE);
    if (operator && !isOperatorShellIdentity(identity)) throw new Error("Run from an operator terminal.");
    if (alias === "rebind") {
      const config = bridgeConfig(target);
      const result = runtime.commands.canopy(config.alias).rebind(config,seq);
      return printResult(parsed,result,()=>`Transferred ${result.moved} unfinished Canopy items.`);
    }
    if (alias === "sync") {
      const follow = hasOption(parsed, "follow");
      let retry = 1000;
      do {
        const config = bridgeConfig(target);
        let stats;
        try {
          stats = await runtime.commands.canopy(config.alias).sync(config, undefined, follow);
          if (!stats.deferred) retry = 1000;
        } catch (error) {
          if (!follow || !(error instanceof CanopyUnavailable)) throw error;
          process.stderr.write(`Canopy unavailable. Retrying in ${retry / 1000}s.\n`);
          await new Promise(resolve => setTimeout(resolve, retry));
          retry = Math.min(retry * 2, 60000);
          continue;
        }
        if (!follow || stats.sent || stats.received || stats.cancelled || stats.failed || stats.other_binding || stats.deferred || stats.wake !== "none")
          printResult(parsed, stats, () => JSON.stringify(stats));
        if (follow) {
          await new Promise(resolve => setTimeout(resolve, stats.deferred ? retry : 1000));
          if (stats.deferred) retry = Math.min(60000,retry*2);
        }
      } while (follow);
      return;
    }
    if (alias === "binding") {
      const inbox = runtime.commands.canopy(target).inbox;
      return printResult(parsed, { alias:target, inbox }, () => inbox);
    }
    const box = runtime.commands.canopy(target, identity);
    if (alias === "inbox") {
      const items = box.list();
      const failures = box.failures();
      return printResult(parsed, { items, failures }, () => [...failures.map(f=>`#${f.seq} failed (${f.failure})`),...items.map(item =>
        sanitizeChatText(`External · #${item.seq} · ${item.external.from} · no authority${item.unavailable?.length ? " · attachments unavailable" : ""}
${item.external.body}`)
      )].join("\n\n") || "No external mail.");
    }
    if (alias === "artifact" && hasOption(parsed, "json") && !hasOption(parsed, "text") && /^[1-9]\d*$/.test(seq)) {
      return printResult(parsed, box.artifact(Number(seq), rest[2]), () => "");
    }
    if (!replying || !hasOption(parsed, "stdin") || !/^[1-9]\d*$/.test(seq)) throw new Error(KEEPER_USAGE);
    const body = await readAllStdin();
    const result = alias === "reply-file" ? box.replyFile(Number(seq), body) : box.reply(Number(seq), body);
    return printResult(parsed, result, () => `Canopy #${result.seq} ${result.state}`);
  }
  if (action === "notice") {
    const proof = getStringOption(parsed, "mark-reviewed");
    if (!alias || !/^[1-9]\d*$/.test(alias) || rest.length ||
        [...parsed.options.keys()].some(key => !["json", "text", "mark-reviewed"].includes(key)) ||
        (hasOption(parsed, "mark-reviewed") && !/^[a-f0-9]{64}$/.test(proof ?? ""))) {
      throw new Error("Usage: tt keeper notice <event-seq> [--mark-reviewed <fingerprint>]");
    }
    const notice = runtime.commands.keeperNotice(deriveCliIdentity(parsed), Number(alias), proof);
    printResult(parsed, notice, () => formatKeeperNotice(notice));
    return;
  }
  if (action === "inbox") {
    if (alias || rest.length || ["agent", "in", "set", "after", "before"].some(key => hasOption(parsed, key))) {
      throw new Error("Read only your own registered inbox with tt keeper inbox [--timeout 30] [--limit 20].");
    }
    const identity = deriveCliIdentity(parsed);
    const wait = parseWaitTimeout(parsed) ?? 0;
    if (wait > 60_000) throw new Error("--timeout is at most 60 seconds.");
    const limit = parseOptionalInteger(parsed, "limit");
    const deadline = Date.now() + wait;
    for (;;) {
      const page = runtime.commands.keeperInboxCatchUp(identity, limit);
      const left = deadline - Date.now();
      if (page.items.length || left <= 0) {
        printResult(parsed, page, () => {
          const lines: string[] = [];
          if (page.items.length) {
            lines.push(...page.items.map(item => sanitizeChatText(item.text)));
            if (page.has_more) lines.push("More deliveries remain. Read again after acknowledging these.");
          }
          if (page.delivery_gaps) {
            lines.push(...formatKeeperDeliveryGaps(page.delivery_gaps));
          }
          for (const notice of page.reviewable_notices ?? []) {
            lines.push(`Manual review · ${notice.event_type} · tt keeper notice ${notice.event_seq}`);
          }
          if (page.overdue_blockers?.length) {
            lines.push(...formatKeeperOverdueBlockers(page.overdue_blockers));
          }
          return lines.length ? lines.join("\n") : "No unacknowledged keeper deliveries.";
        });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(left, 500)));
    }
  }
  if (action === "list") {
    if (alias || rest.length) throw new Error(KEEPER_USAGE);
    if (hasOption(parsed, "in") || hasOption(parsed, "set")) {
      throw new Error("keeper list shows every inbox with all its rooms and sets; it takes no --in or --set.");
    }
    const serverRun = new Map(listServerKeepers(resolveDataDir()).map(keeper => [keeper.alias, keeper]));
    const keepers = runtime.commands.listKeepers().map(keeper => {
      const server = serverRun.get(keeper.alias);
      return server ? { ...keeper, server_run: true as const, server } : keeper;
    });
    // A keeper the server has started shows here from the start, before its session has registered.
    const starting = [...serverRun.values()].filter(server => !keepers.some(keeper => keeper.alias === server.alias));
    printResult(parsed, { keepers, ...(starting.length ? { starting } : {}) }, () => {
      const lines = keepers.length || !starting.length ? keeperListLines(keepers) : [];
      const listed = lines.flatMap((line) => {
        const server = serverRun.get(line.split(" · ", 1)[0]!);
        return server ? [line, `  ${serverKeeperLine(server)}`] : [line];
      });
      return [...listed, ...starting.map(server => `${server.alias} · not registered yet · ${serverKeeperLine(server)}`)].join("\n");
    });
    return;
  }
  if (action === "sign-in") {
    if (!alias || rest.length || parsed.options.size) throw new Error("Usage: rooms keeper sign-in <alias>");
    const identity = deriveCliIdentity(parsed);
    if (!isOperatorShellIdentity(identity)) throw new Error("Run keeper sign-in from an operator terminal.");
    return signInServerKeeper(resolveDataDir(), alias, identity.agent_id);
  }
  if (action === "open") return openKeeper(runtime, parsed, alias, rest);
  if (action === "setup-antigravity") {
    if (hasOption(parsed, "check")) {
      await handleAntigravitySetupCheck(parsed);
      return;
    }
    if (alias || rest.length) throw new Error("Usage: rooms keeper setup-antigravity [--check] [--print] [--json]");
    for (const flag of parsed.options.keys()) {
      if (!["print", "json", "text"].includes(flag)) throw new Error(`keeper setup-antigravity takes no --${flag}.`);
    }
    const dataDir = resolveDataDir();
    const isStandalone = path.basename(process.execPath).toLowerCase() !== "node" && !process.execPath.endsWith("node.exe");
    const command = process.execPath;
    const cliScript = process.argv[1] ? path.resolve(process.argv[1]) : null;
    const args = isStandalone || !cliScript ? ["antigravity-sidecar"] : [cliScript, "antigravity-sidecar"];
    if (hasOption(parsed, "print")) {
      const manifest = buildAntigravitySidecarManifest({ command, args, dataDir });
      printResult(parsed, { dry_run: true, manifest }, () => [
        "Preview of ~/.gemini/config/sidecars/shrooms-keeper/sidecar.json:",
        JSON.stringify(manifest, null, 2),
        "",
        "Run without --print to write sidecar.json (never modifies config.json)."
      ].join("\n"));
      return;
    }
    const installed = installAntigravitySidecarManifest({ command, args, dataDir });
    printResult(parsed, { path: installed.path, manifest: installed.manifest }, () => [
      `Wrote Antigravity Desktop sidecar manifest at ${installed.path}.`,
      "Next steps:",
      "1. Open Antigravity Desktop > Automations and enable Shrooms Keeper (Shrooms never edits config.json).",
      "2. Open a dedicated Antigravity Desktop chat outside any room and run: rooms keeper register <alias>",
      "3. Complete the one-time verification code sent to that chat."
    ].join("\n"));
    return;
  }
  if (action === "start" || action === "stop" || action === "restart") return serverKeeper(runtime, parsed, action, alias, rest);
  if (action === "remote") return serverKeeperRemote(runtime, parsed, alias, rest);
  if (action === "rename") return renameKeeperCommand(runtime, parsed, alias, rest);
  if (rest.length || !action || !["register", "unregister", "set", "show", "clear"].includes(action)) throw new Error(KEEPER_USAGE);
  if (Boolean(alias) !== (action === "register" || action === "unregister" || action === "set")) throw new Error(KEEPER_USAGE);
  if ((action === "set" || action === "clear") && hasOption(parsed, "agent") && isKnownHarnessCliEnv()) {
    throw new Error("Set or clear the keeper from the operator's console or shell without an --agent override.");
  }
  const identity = deriveCliIdentity(parsed);
  if (action === "register") {
    if (hasOption(parsed, "in")) throw new Error("Register the inbox outside the room. Use keeper set to designate it for a room.");
    if (hasOption(parsed, "set")) throw new Error("Register the inbox on its own. Use keeper set <alias> --set <set> to designate it for a saved set.");
    const verifyCode = hasOption(parsed, "verify") ? getStringOption(parsed, "verify") : undefined;
    if (hasOption(parsed, "verify") && !verifyCode) throw new Error("--verify needs the one-time verification code sent to this chat.");
    const detected = detectVisitorReturnAddress(process.env, identity);
    if (detected?.transport === "antigravity_app" && !verifyCode) {
      const challenge = runtime.commands.createAntigravityKeeperChallenge(identity, alias);
      if (challenge.already_registered) {
        await runtime.commands.flushWakes(undefined, challenge.inbox.agent_id).catch(() => { /* pending wakes stay durable */ });
        printResult(parsed, challenge.inbox, () => `Registered keeper inbox ${challenge.inbox.alias} via ${challenge.inbox.transport}.`);
        return;
      }
      const delivery = await sendAntigravityRegistrationChallenge(resolveDataDir(), {
        challenge_id: challenge.challenge_id,
        conversation_id: challenge.conversation_id
      });
      if (delivery.outcome === "queued" || delivery.outcome === "woken") {
        printResult(parsed, {
          status: "verification_sent",
          alias: challenge.alias,
          expires_at: challenge.expires_at
        }, () => [
          `Sent a one-time verification code to this Antigravity Desktop chat (expires ${challenge.expires_at}).`,
          `Check the verification message in this chat and run: rooms keeper register ${challenge.alias} --verify <code>`
        ].join("\n"));
        return;
      }
      if (delivery.error === "antigravity_sidecar_unavailable") {
        throw new ProtocolError(
          "invalid_input",
          "Antigravity Desktop sidecar is not running. Run `rooms keeper setup-antigravity`, enable Shrooms Keeper in Antigravity Desktop > Automations, then retry."
        );
      }
      throw new ProtocolError(
        "invalid_input",
        `Could not deliver the Antigravity Desktop verification code (${delivery.error ?? "unknown error"}). Confirm this chat is open in Antigravity Desktop and Shrooms Keeper is enabled in Automations.`
      );
    }
    try {
      const inbox = verifyCode
        ? runtime.commands.verifyAntigravityKeeperChallenge(identity, alias, verifyCode, { allow_reattach: !hasOption(parsed, "agent") })
        : runtime.commands.registerKeeper(identity, alias, { allow_reattach: !hasOption(parsed, "agent") });
      await runtime.commands.flushWakes(undefined, inbox.agent_id).catch(() => { /* pending wakes stay durable */ });
      printResult(parsed, inbox, () => inbox.reattached
        ? `Reattached keeper inbox ${inbox.alias} via ${inbox.transport}.`
        : `Registered keeper inbox ${inbox.alias} via ${inbox.transport}.`);
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== "keeper_alias_in_use") throw error;
      const endpoint = detectVisitorReturnAddress(process.env, identity);
      if (!endpoint || !identity.process_metadata.harness_name || hasOption(parsed, "agent")) throw error;
      const takeover = runtime.commands.prepareKeeperTakeover({
        alias,
        agent_id: identity.agent_id,
        endpoint,
        ...(verifyCode ? { verification_code: verifyCode } : {})
      });
      const normalized = takeover.request.caller.alias;
      const commands = takeover.request.rooms.map(room => `tt keeper set ${normalized} --in ${room.room_id}`);
      const fallback = takeover.request.same_session
        ? `Re-run tt keeper register ${normalized} from this same session when browser approval is available to preserve room assignments and pending deliveries. Only run tt keeper unregister ${normalized} from the operator shell if you want to permanently retire this inbox and drop its room assignments.`
        : [`From the operator shell run tt keeper unregister ${normalized}.`,
          `From the new session run tt keeper register ${normalized}.`,
          ...(commands.length ? [`From the operator shell restore the rooms with ${commands.join(" and ")}.`] : [])].join(" ");
      const result = await fulfillKeeperApproval(takeover, fallback, prompt);
      if (result.keeper_approval === "approved") {
        await runtime.commands.flushWakes(undefined, identity.agent_id).catch(() => { /* pending wakes stay durable */ });
      }
      printResult(parsed, { ...result, alias: normalized }, () => result.keeper_message);
    }
    return;
  }
  if (action === "unregister") {
    if (hasOption(parsed, "in")) throw new Error("Use keeper clear to remove one room's designation.");
    if (hasOption(parsed, "set")) throw new Error("Use keeper clear --set <set> to remove a saved set's approval.");
    const unregistered = runtime.commands.unregisterKeeper(identity, alias);
    printResult(parsed, { unregistered }, () => unregistered ? "Keeper inbox unregistered." : "No such keeper inbox.");
    return;
  }
  if (hasOption(parsed, "in") && !getStringOption(parsed, "in")) throw new Error("--in needs a room.");
  if (hasOption(parsed, "set")) return handleSetKeeperCommand(runtime, parsed, action as "set" | "show" | "clear", alias, prompt);
  const room = briefTarget(runtime, parsed, undefined);
  if (action === "set" && !identity.agent_id.startsWith("human:")) {
    const result = await approveRoomKeeper(runtime, room.room_id, identity, process.env, alias!, prompt);
    const keeper = runtime.commands.getRoomKeeper(room.room_id);
    printResult(parsed, { room_id: room.room_id, keeper, ...result },
      () => result?.keeper_message ?? formatKeeper(keeper));
    return;
  }
  const moveBefore = action === "show" ? null : runtime.commands.getRoomKeeperMoveState(room.room_id);
  const inbox = action === "show" ? runtime.commands.getRoomKeeper(room.room_id)
    : runtime.commands.setRoomKeeper(identity, {
        room_id: room.room_id,
        alias: action === "clear" ? null : alias,
        expected: {
          move_fence: {
            v: 1,
            current_inbox: moveBefore!.keeper_inbox,
            revision: moveBefore!.revision,
            pending_digest: moveBefore!.pending_digest
          }
        }
      });
  const moveAfter = action === "show" ? null : runtime.commands.getRoomKeeperMoveState(room.room_id);
  const changed = moveBefore !== null && moveAfter !== null && (moveBefore.keeper_inbox !== moveAfter.keeper_inbox || moveBefore.keeper_alias !== (inbox?.alias ?? null));
  const failedPending = changed ? moveBefore.pending_deliveries : 0;
  const dispatching = changed ? moveBefore.dispatching_deliveries : 0;
  printResult(parsed, {
    room_id: room.room_id,
    keeper: inbox,
    ...(moveBefore !== null ? { failed_pending_deliveries: failedPending, dispatching_deliveries: dispatching } : {})
  }, () => {
    const lines = [formatKeeper(inbox)];
    if (failedPending > 0) {
      lines.push(`  ${failedPending} pending keeper ${failedPending === 1 ? "delivery" : "deliveries"} failed.`);
    }
    if (dispatching > 0) {
      lines.push(`  ${dispatching} in-flight ${dispatching === 1 ? "delivery continues" : "deliveries continue"} on the previous keeper.`);
    }
    if (action !== "show" || !inbox || inbox.reachable) return lines.join("\n");
    lines.push(staleKeeperHint(inbox));
    return lines.join("\n");
  });
}

/**
 * `keeper rename <alias> <new-alias>`: the operator gives a keeper a new name.
 * Its rooms, conversation and session are the same ones.
 */
export async function renameKeeperCommand(
  runtime: Runtime, parsed: ParsedCommand, alias: string | undefined, rest: string[],
  deps: { insideHarness: () => boolean } = { insideHarness: () => runningInsideHarness() !== null }
): Promise<void> {
  if (!alias || rest.length !== 1) throw new Error(KEEPER_USAGE);
  for (const flag of parsed.options.keys()) {
    if (!["json", "text", "agent"].includes(flag)) throw new Error(`keeper rename takes no --${flag}.\n${KEEPER_USAGE}`);
  }
  if (deps.insideHarness()) throw new Error("Run rooms keeper rename from an operator shell, not inside an agent session.");
  const identity = deriveCliIdentity(parsed);
  const renamed = renameKeeper(resolveDataDir(), runtime.commands, identity, { alias, newAlias: rest[0]! });
  const notice = await tellRenamedKeeper(runtime.commands, identity, renamed);
  printResult(parsed, { ...renamed, keeper_told: notice === "delivered", notice },
    () => [...keeperRenameLines(renamed), keeperRenameNoticeLine(notice)].join("\n"));
}

/**
 * `keeper start|stop|restart <alias>`: a keeper the rooms server starts and
 * keeps alive. Its session registers itself, so nothing has to be typed.
 */
export async function serverKeeper(
  runtime: Runtime, parsed: ParsedCommand, action: "start" | "stop" | "restart", alias: string | undefined, rest: string[],
  deps: { insideHarness: () => boolean } = { insideHarness: () => runningInsideHarness() !== null }
): Promise<void> {
  if (!alias || rest.length) throw new Error(KEEPER_USAGE);
  const allowed = action === "start" ? ["harness", "model", "restricted", "full", "no-remote", "json", "text"] : ["json", "text"];
  for (const flag of parsed.options.keys()) {
    if (!allowed.includes(flag)) throw new Error(`keeper ${action} takes no --${flag}.\n${KEEPER_USAGE}`);
  }
  if (hasOption(parsed, "restricted") && hasOption(parsed, "full")) throw new Error("Choose --restricted or --full, not both.");
  if (deps.insideHarness()) {
    throw new Error(`Run rooms keeper ${action} from an operator shell, not inside an agent session.`);
  }
  const actor = deriveCliIdentity(parsed).agent_id;
  const dataDir = resolveDataDir();
  if (action === "start") {
    const name = alias.trim().toLowerCase();
    const registered = runtime.commands.listKeepers().find(keeper => keeper.alias === name);
    const harness = hasOption(parsed, "harness") ? getStringOption(parsed, "harness") : "claude";
    if (harness !== "claude" && harness !== "codex") throw new Error("Choose --harness claude or codex.");
    if (parsed.options.get("model") === true) throw new Error("--model needs a model ID.");
    const rawModel = hasOption(parsed, "model") ? parsed.options.get("model") : undefined;
    const result = startServerKeeper(dataDir, {
      alias, actor, harness, full: hasOption(parsed, "full"), remote: harness === "claude" && !hasOption(parsed, "no-remote"),
      ...(rawModel !== undefined ? { model: String(rawModel) } : {}),
      registration: registered ? { reachable: registered.reachable } : null,
      roomCovers: folder => runtime.commands.peekRoomForPath({ context_path: folder }).room !== null
    });
    printResult(parsed, result, () => serverKeeperStartLines(result.status, result.keeper).join("\n"));
    return;
  }
  const keeper = action === "stop" ? stopServerKeeper(dataDir, { alias, actor }) : restartServerKeeper(dataDir, { alias, actor });
  printResult(parsed, { status: action === "stop" ? "stopping" : "restarting", keeper }, () => action === "stop"
    ? `Keeper ${keeper.alias} is stopping. The server unregisters its inbox once its session has ended.` +
      (keeper.remote === "off" ? "" : `\nIts "keeper ${keeper.alias}" entry stays in Claude's session list until you archive it there.`)
    : `Keeper ${keeper.alias} restarts in the same session; rooms keeper list shows it when it is back.`);
}

export async function serverKeeperRemote(
  runtime: Runtime, parsed: ParsedCommand, alias: string | undefined, rest: string[],
  deps: { insideHarness: () => boolean } = { insideHarness: () => runningInsideHarness() !== null }
): Promise<void> {
  const mode = rest[0]?.trim().toLowerCase();
  if (!alias || rest.length !== 1 || (mode !== "on" && mode !== "off")) throw new Error(KEEPER_USAGE);
  for (const flag of parsed.options.keys()) {
    if (!["json", "text"].includes(flag)) throw new Error(`keeper remote takes no --${flag}.\n${KEEPER_USAGE}`);
  }
  if (deps.insideHarness()) {
    throw new Error("Run rooms keeper remote from an operator shell, not inside an agent session.");
  }
  const actor = deriveCliIdentity(parsed).agent_id;
  const dataDir = resolveDataDir();
  const enabled = mode === "on";
  const normalized = alias.trim().toLowerCase();
  const target = listServerKeepers(dataDir).find(entry => entry.alias === normalized);
  if (!target) {
    throw new ProtocolError("unknown_target",
      `The server runs no keeper named ${normalized}. \`rooms keeper list\` shows every keeper.`);
  }
  if (target.generation === null || !target.session_id) {
    throw new ProtocolError("target_active", `Keeper ${target.alias} is not running right now. Refresh and try again.`);
  }
  const expectedInbox = runtime.commands.listKeepers({ conversationTokens: true })
    .find(entry => entry.alias === target.alias)?.conversation_inbox;
  const keeper = setServerKeeperRemoteControl(dataDir, {
    alias: target.alias,
    worker_id: target.worker_id,
    generation: target.generation,
    session_id: target.session_id,
    expected_version: target.desired_version,
    enabled,
    actor,
    verifyRegistration: (current) => {
      const actual = runtime.commands.listKeepers({ conversationTokens: true })
        .find(entry => entry.alias === current.alias)?.conversation_inbox;
      if (actual !== expectedInbox) {
        throw new ProtocolError("keeper_changed", "This keeper's registration changed. Check rooms keeper list and try again.");
      }
    }
  });
  printResult(parsed, {
    alias: keeper.alias,
    worker_id: keeper.worker_id,
    generation: keeper.generation,
    desired_version: keeper.desired_version,
    remote_desired: keeper.remote_desired,
    remote: keeper.remote
  }, () => `Requested remote control ${enabled ? "on" : "off"} for ${keeper.alias}. Check rooms keeper list to confirm live status.`);
}

export function serverKeeperStartLines(status: "started" | "resumed" | "running" | "sign_in_needed", keeper: ServerKeeper): string[] {
  if (status === "sign_in_needed") return [serverKeeperLine(keeper)];
  const modelParts: string[] = [];
  if (keeper.configured_model) modelParts.push(`configured model ${keeper.configured_model}`);
  if (keeper.observed_model) modelParts.push(`observed model ${keeper.observed_model}`);
  const modelNote = modelParts.length ? ` · ${modelParts.join(", ")}` : "";
  if (keeper.harness === "codex") return [`Codex keeper ${keeper.alias} · ${status}${modelNote} · private profile, read-only, no terminal or remote control.`];
  const head = status === "running" ? `Keeper ${keeper.alias} is already running on the server${modelNote}.`
    : status === "resumed" ? `Keeper ${keeper.alias} continues in its own session${modelNote}.`
      : `Keeper ${keeper.alias} is starting on the server${modelNote}. It registers itself within about a minute; rooms keeper list shows it.`;
  return [
    head,
    keeper.restricted
      ? "It runs rooms commands and reads files on its own. Anything else is declined and listed by rooms server approvals; --full lets it use other tools."
      : "It uses tools without asking, with your account's access.",
    ...(keeper.remote === "off" ? [] : keeper.remote === "on" ? [`Remote Control: ${keeper.remote_url}`]
      : ["It appears in Claude's session list on your other devices as \"keeper " + keeper.alias + "\" once it is up."])
  ];
}

/**
 * `keeper open <alias>`: a new desktop session with the registration line
 * typed in. The session registers itself when the operator presses Enter.
 */
export async function openKeeper(
  runtime: Runtime, parsed: ParsedCommand, alias: string | undefined, rest: string[],
  deps: { insideHarness: () => boolean; open: typeof openKeeperSession } =
    { insideHarness: () => runningInsideHarness() !== null, open: openKeeperSession }
): Promise<void> {
  if (!alias || rest.length) throw new Error(KEEPER_USAGE);
  for (const flag of ["in", "set", "agent"]) {
    if (hasOption(parsed, flag)) throw new Error(`keeper open takes no --${flag}. Designate the keeper with keeper set once it has registered.`);
  }
  for (const flag of parsed.options.keys()) {
    if (!["harness", "print", "json", "text"].includes(flag)) throw new Error(`Unknown option --${flag}.\n${KEEPER_USAGE}`);
  }
  if (parsed.options.get("harness") === true) throw new Error("--harness needs claude or codex.");
  const plan = planKeeperOpen({
    alias, harness: getStringOption(parsed, "harness"), dataDir: resolveDataDir(),
    aliasTaken: name => runtime.commands.listKeepers().some(keeper => keeper.alias === name),
    roomCovers: folder => runtime.commands.peekRoomForPath({ context_path: folder }).room !== null
  });
  if (hasOption(parsed, "print")) {
    printResult(parsed, { ...plan, opened: false }, () =>
      [`Link: ${plan.url}`, `Folder: ${plan.folder}`, `Line: ${plan.line}`].join("\n"));
    return;
  }
  if (deps.insideHarness()) {
    throw new Error("Run rooms keeper open from an operator shell, not inside an agent session. Use --print to see the link and the line.");
  }
  const outcome = await deps.open(plan);
  printResult(parsed, { ...plan, ...outcome }, () => keeperOpenLines(plan, outcome).join("\n"));
}

/** `keeper set|show|clear --set NAME`: one designation and approval for every room of a saved set. */
async function handleSetKeeperCommand(
  runtime: Runtime, parsed: ParsedCommand, action: "set" | "show" | "clear", alias: string | undefined, prompt: ApprovalPrompter
): Promise<void> {
  const setName = getStringOption(parsed, "set");
  if (!setName) throw new Error("--set needs a saved set name.");
  if (hasOption(parsed, "in")) throw new Error("Use either --in or --set, not both.");
  const missing = () => new ProtocolError("set_not_found", `No saved set named "${setName}". Run \`rooms set list\` to see saved sets.`);
  if (action === "show") {
    const state = runtime.commands.getSetKeeper(setName);
    if (!state) throw missing();
    printResult(parsed, state, () => setKeeperLines(state).join("\n"));
    return;
  }
  const identity = deriveCliIdentity(parsed);
  if (action === "set" && !identity.agent_id.startsWith("human:")) {
    if (!runtime.commands.getRoomSet(setName)) throw missing();
    const result = await approveSetKeeper(runtime, setName, identity, process.env, alias!, prompt);
    printResult(parsed, { set: setName, ...result, keeper: runtime.commands.getSetKeeper(setName) },
      () => result?.keeper_message ?? "No keeper change.");
    return;
  }
  if (action === "set") {
    const outcome = runtime.commands.setSetKeeper(identity, { set_name: setName, alias: alias! });
    const state = runtime.commands.getSetKeeper(setName);
    printResult(parsed, { set: setName, set_keeper: outcome, keeper: state }, () =>
      [`Approved keeper ${outcome.alias} for every folder of set ${setName}.`, describeSetKeeperOutcome(outcome)].join("\n"));
    return;
  }
  const cleared = runtime.commands.clearSetKeeper(identity, { set_name: setName });
  printResult(parsed, cleared, () => {
    if (!cleared.alias) return `Set ${setName} has no keeper approval.`;
    return [`Dropped keeper ${cleared.alias}'s approval for set ${setName}.`,
      cleared.cleared.length ? `Cleared ${cleared.alias} from ${cleared.cleared.length} ${cleared.cleared.length === 1 ? "room" : "rooms"}: ${cleared.cleared.map(sanitizeChatText).join(", ")}.` : `No room of the set had ${cleared.alias} as keeper.`,
      ...(cleared.kept.length ? [`Left unchanged (another keeper): ${cleared.kept.map((room) => `${sanitizeChatText(room.canonical_path)} (${room.alias})`).join(", ")}.`] : [])
    ].join("\n");
  });
}

export const DEP_USAGE = [
  "tt dep request ROOM BRIEF --done-when CRITERION --request-key KEY [--goal G1] [--in ROOM]",
  "tt dep list | show D1 | accept D1 | decline D1 REASON | verify D1 | clear D1 | cancel D1 REASON [--in ROOM]",
  "tt dep note D1 TEXT [--request-key KEY] [--in ROOM]"
].join("\n");

export function formatDependency(result: ReturnType<Runtime["commands"]["dependency"]>) {
  const rows = "id" in result ? [result] : result.dependencies;
  const lines = rows.map(d => [
    `${d.dependency_id} ${d.status} · ${d.requester_room_id ?? "(deleted)"} ${d.requester_goal_id ?? ""} ${d.requester_blocker_id} → ${d.target_room_id ?? "(deleted)"} ${d.provider_goal_id ?? ""}`,
    d.brief, "Done when: " + d.completion_criterion, d.outcome_evidence
  ].filter(Boolean).join("\n"));
  if ("notes" in result) for (const n of result.notes) lines.push(`${n.created_at} ${n.actor} (${n.room_id}): ${n.body}`);
  return lines.map(sanitizeChatText).join("\n") || "No dependencies.";
}

export async function handleDependencyCommand(runtime: Runtime, parsed: ParsedCommand) {
  const [action, id, ...words] = parsed.positionals;
  if (!["request","list","show","accept","decline","verify","clear","cancel","note"].includes(action) ||
      (action === "list" ? !!id : !id) || (words.length && !["request","note","decline","cancel"].includes(action)) ||
      (hasOption(parsed,"in") && !getStringOption(parsed,"in"))) throw new Error(DEP_USAGE);
  const identity = deriveCliIdentity(parsed);
  const result = runtime.commands.dependency(identity, {
    room_id: briefTarget(runtime, parsed, undefined, true).room_id, action,
    operator: isOperatorShellIdentity(identity) && !hasOption(parsed,"agent"),
    ...(action === "request" ? { target_room_id: briefTarget(runtime, parsed, id, true).room_id } : { dependency_id: id }),
    request_key: getStringOption(parsed, "request-key"), goal_id: getStringOption(parsed, "goal"),
    completion_criterion: getStringOption(parsed,"done-when"), body: await readRoomText(parsed, words)
  });
  printResult(parsed, result, () => formatDependency(result));
}


export const GOAL_USAGE = [
  "tt goal add <brief> --done-when CRITERION [--in ROOM] [--set-goal SG<N>] [--stdin]",
  "tt goal add <brief> --done-when CRITERION --set <set> [--stdin]",
  "tt goal list [--all] [--in ROOM | --set <set>]",
  "tt goal show <G<N> | SG<N>> [--in ROOM]",
  "tt goal confirm <G<N>...|all> [--in ROOM]",
  "tt goal edit <G<N>> [<brief> | --stdin] [--done-when CRITERION] [--in ROOM]",
  "tt goal follow <G<N>> <request-id> [--in ROOM]",
  "tt goal unfollow <G<N>> [--in ROOM]",
  "tt goal close <G<N>> <done|failed|withdrawn> <evidence or reason> [--in ROOM] [--stdin]",
  "tt goal close <SG<N>> <done|failed|withdrawn> <evidence or reason> [--force] [--stdin]"
].join("\n");

function formatGoal(goal: RoomGoal, detail: boolean): string {
  const link = goal.set_goal_id ? ` → ${goal.set_goal_id}` : "";
  const summary = `${reconfirmLabel(goal.goal_id, goal.needs_reconfirm)}${link} (${goal.status})  ${sanitizeChatText(detail ? goal.brief : excerpt(goal.brief))}`;
  if (!detail) return summary;
  return [summary, `Done when ${sanitizeChatText(goal.completion_criterion)}`,
    `Opened ${goal.created_at} by ${sanitizeChatText(goal.created_by)}`,
    ...(goal.closed_at ? [`Closed ${goal.closed_at} by ${sanitizeChatText(goal.closed_by ?? "")} · #${goal.closure_event_seq}`,
      sanitizeChatText(goal.evidence ?? "")] : [])].join("\n");
}

function formatSetGoal(goal: SetGoalWithRollup, detail: boolean, surfaceOpenChildren = false): string {
  const setLabel = `set ${sanitizeChatText(goal.set_name)}${goal.set_removed_at ? ", removed" : ""}`;
  const summary = `${goal.goal_id} (${setLabel} · ${goal.status} · ${setGoalRollupLabel(goal.rollup)})  ${sanitizeChatText(detail ? goal.brief : excerpt(goal.brief))}`;
  if (!detail) return summary;
  const lines = [
    summary,
    `Done when ${sanitizeChatText(goal.completion_criterion)}`,
    `Opened ${goal.created_at} by ${sanitizeChatText(goal.created_by)}`
  ];
  if (goal.closed_at) {
    lines.push(`Closed ${goal.closed_at} by ${sanitizeChatText(goal.closed_by ?? "")}`, sanitizeChatText(goal.evidence ?? ""));
  }
  const coverage = goal.set_removed_at === null
    ? ` (${goal.rollup.rooms_with_goals}/${goal.rollup.rooms_in_set} set rooms with linked goals)`
    : "";
  lines.push(`Rollup: ${setGoalRollupLabel(goal.rollup)}${coverage}`);
  for (const child of goal.rollup.children) {
    const outside = child.in_set ? "" : ", room no longer in set";
    lines.push(`  ${sanitizeChatText(child.room_name)} ${child.goal_id} (${child.status}${outside})  ${sanitizeChatText(excerpt(child.brief))}`);
    if (child.evidence) lines.push(`    evidence: ${sanitizeChatText(excerpt(child.evidence))}`);
  }
  if (surfaceOpenChildren) {
    const openChildren = goal.rollup.children.filter((child) => child.status === "open");
    if (openChildren.length > 0) {
      lines.push(
        `Note: ${openChildren.length} room ${openChildren.length === 1 ? "goal remains" : "goals remain"} open (left untouched): ` +
        openChildren.map((child) => `${sanitizeChatText(child.room_name)} ${child.goal_id}`).join(", ")
      );
    }
  }
  return lines.join("\n");
}

export async function handleGoalCommand(runtime: Runtime, parsed: ParsedCommand): Promise<void> {
  const [action, ...args] = parsed.positionals;
  if (!action || !["add", "list", "show", "close", "confirm", "edit", "follow", "unfollow"].includes(action)) throw new Error(GOAL_USAGE);
  if (hasOption(parsed, "in") && !getStringOption(parsed, "in")) throw new Error("--in needs a room.");
  if (hasOption(parsed, "set") && !getStringOption(parsed, "set")) throw new Error("--set needs a saved set name.");
  if (hasOption(parsed, "set-goal") && !getStringOption(parsed, "set-goal")) throw new Error("--set-goal needs a set goal id like SG1.");
  const setName = getStringOption(parsed, "set");
  const setGoalLink = getStringOption(parsed, "set-goal");
  if (setName && hasOption(parsed, "in")) throw new Error("Use either --set or --in, not both.");
  if (setGoalLink && action !== "add") throw new Error("--set-goal is only used with goal add.");

  if (action === "list") {
    if (args.length) throw new Error(GOAL_USAGE);
    if (setName) {
      const goals = runtime.commands.listSetGoals({ set_name: setName, all: hasOption(parsed, "all") });
      printResult(parsed, { set: setName, goals }, () => goals.length ? goals.map((goal) => `Set goal ${formatSetGoal(goal, false)}`).join("\n") : "No set goals.");
      return;
    }
    const roomId = briefTarget(runtime, parsed, undefined).room_id;
    const goals = runtime.commands.listGoals({ room_id: roomId, all: hasOption(parsed, "all") });
    printResult(parsed, { room_id: roomId, goals }, () => goals.length ? goals.map((goal) => `Room goal ${formatGoal(goal, false)}`).join("\n") : "No room goals.");
    return;
  }

  if (action === "show") {
    if (args.length !== 1) throw new Error(GOAL_USAGE);
    if (setName) throw new Error("--set is only used with goal add or goal list; SG<N> ids are global.");
    if (isSetGoalId(args[0])) {
      if (hasOption(parsed, "in")) throw new Error("Set goals are global; omit --in.");
      const goal = runtime.commands.getSetGoal({ goal_id: args[0] });
      printResult(parsed, goal, () => `Set goal ${formatSetGoal(goal, true)}`);
      return;
    }
    const roomId = briefTarget(runtime, parsed, undefined).room_id;
    const goal = runtime.commands.getGoal({ room_id: roomId, goal_id: args[0] });
    printResult(parsed, goal, () => `Room goal ${formatGoal(goal, true)}`);
    return;
  }

  const identity = deriveCliIdentity(parsed);
  if (action === "confirm") {
    if (setName || !args.length) throw new Error("Use tt goal confirm G1 [G2 ...] or tt goal confirm all [--in ROOM].");
    const room_id = briefTarget(runtime, parsed, undefined).room_id;
    const confirmed = runtime.commands.confirmGoals(identity, { room_id, goal_ids: args });
    printResult(parsed, { room_id, confirmed }, () => formatReconfirmed(confirmed));
    return;
  }
  if (action === "follow" || action === "unfollow") {
    const [goalId, requestId, ...extra] = args;
    if (!goalId || isSetGoalId(goalId) || setName || extra.length || Boolean(requestId) !== (action === "follow")) throw new Error(GOAL_USAGE);
    const followed = runtime.commands.followGoal(identity, { room_id: briefTarget(runtime, parsed, undefined).room_id,
      goal_id: goalId, request_id: requestId ?? null });
    printResult(parsed, followed, () => followed.request_id
      ? `${followed.goal_id} follows request ${followed.request_id}.` : `${followed.goal_id} follows no request.`);
    return;
  }
  if (action === "edit") {
    const [goalId, ...rest] = args;
    if (!goalId || isSetGoalId(goalId) || setName) throw new Error("Use tt goal edit G<N> [<brief> | --stdin] [--done-when CRITERION] [--in ROOM]. Set goals cannot be edited.");
    const criterion = getStringOption(parsed, "done-when");
    if (hasOption(parsed, "done-when") && !criterion?.trim()) throw new Error("--done-when needs the new completion criterion.");
    const brief = rest.length || hasOption(parsed, "stdin") ? await readRoomText(parsed, rest) : undefined;
    if (brief === undefined && criterion === undefined) throw new Error("Give a new brief, --done-when, or both.");
    const room_id = briefTarget(runtime, parsed, undefined).room_id;
    const before = runtime.commands.getGoal({ room_id, goal_id: goalId });
    const goal = runtime.commands.updateGoal(identity, {
      room_id, goal_id: goalId,
      ...(brief !== undefined ? { brief } : {}),
      ...(criterion !== undefined ? { completion_criterion: criterion } : {})
    });
    const changed = goal.brief !== before.brief || goal.completion_criterion !== before.completion_criterion;
    printResult(parsed, { ...goal, changed }, () => `${changed ? "Edited" : "No change to"} ${formatGoal(goal, true)}`);
    return;
  }
  if (action === "add") {
    const criterion = getStringOption(parsed, "done-when");
    if (!criterion?.trim()) throw new Error('Use tt goal add "brief" --done-when "completion criterion".');
    if (setName) {
      if (setGoalLink) throw new Error("A set goal cannot use --set-goal; link room goals instead.");
      const goal = runtime.commands.addSetGoal(identity, {
        set_name: setName,
        brief: await readRoomText(parsed, args),
        completion_criterion: criterion
      });
      printResult(parsed, goal, () => formatSetGoal(goal, true));
      return;
    }
    const roomId = briefTarget(runtime, parsed, undefined).room_id;
    const goal = runtime.commands.addGoal(identity, {
      room_id: roomId,
      brief: await readRoomText(parsed, args),
      completion_criterion: criterion,
      ...(setGoalLink ? { set_goal_id: setGoalLink } : {})
    });
    printResult(parsed, goal, () => formatGoal(goal, true));
    return;
  }

  const [goalId, status, ...rest] = args;
  if (!goalId || (status !== "done" && status !== "failed" && status !== "withdrawn")) throw new Error(GOAL_USAGE);
  if (setName) throw new Error("--set is only used with goal add or goal list; SG<N> ids are global.");
  if (isSetGoalId(goalId)) {
    if (hasOption(parsed, "in")) throw new Error("Set goals are global; omit --in.");
    const goal = runtime.commands.closeSetGoal(identity, {
      goal_id: goalId,
      status,
      evidence: await readRoomText(parsed, rest),
      force: hasOption(parsed, "force")
    });
    printResult(parsed, goal, () => formatSetGoal(goal, true, true));
    return;
  }
  const roomId = briefTarget(runtime, parsed, undefined).room_id;
  const goal = runtime.commands.closeGoal(identity, {
    operator: isOperatorShellIdentity(identity) && !hasOption(parsed, "agent"),
    room_id: roomId,
    goal_id: goalId,
    status,
    evidence: await readRoomText(parsed, rest)
  });
  printResult(parsed, goal, () => formatGoal(goal, true));
}

function formatBlocker(blocker: RoomBlocker): string {
  let status = "open";
  if (blocker.resolution_event_seq !== null) status = `resolved in #${blocker.resolution_event_seq}`;
  else if (blocker.closed_at) status = "withdrawn";
  else if (blocker.overdue) {
    const reason = blocker.overdue.explicit_wait?.reason
      ? ` — ${sanitizeChatText(blocker.overdue.explicit_wait.reason)}`
      : "";
    status = `open ${blocker.overdue.age_label} · ${blocker.overdue.state_label}${reason}`;
  }
  const next = blocker.closed_at === null && blocker.overdue ? `  [next: ${blocker.overdue.next_action}]` : "";
  return `${reconfirmLabel(blocker.blocker_id, blocker.needs_reconfirm)}${blocker.goal_id ? ` → ${blocker.goal_id}` : ""} (${status})  ${sanitizeChatText(blocker.body)}${next}`;
}

export async function handleLiaisonCommand(runtime: Runtime, parsed: ParsedCommand): Promise<void> {
  const [action, target] = parsed.positionals;
  const room = briefTarget(runtime, parsed, undefined);
  const identity = deriveCliIdentity(parsed);
  if (action === "set" && target) {
    const result = runtime.commands.setLiaison(identity, { room_id: room.room_id, liaison_agent_id: target });
    printResult(parsed, result, () => `Liaison is ${result.liaison_agent_id}.`);
    return;
  }
  if (action === "clear" && !target) {
    const result = runtime.commands.setLiaison(identity, { room_id: room.room_id, liaison_agent_id: null });
    printResult(parsed, result, () => "Liaison cleared. The room picks one from its live members.");
    return;
  }
  throw new Error("Usage: tt liaison set <agent> | clear [--in ROOM]");
}

export const BLOCKER_USAGE = "tt blocker add <facts and question> [--goal G<N>] | list [--all] | confirm <B<N>...|all> | wait <id> --until <duration|ISO> --asked-operator <reason> | withdraw <id> <reason> [--in ROOM] [--stdin]";

export function formatReconfirmed(ids: string[]): string {
  return ids.length ? `Reconfirmed ${compactOpenItems(ids)}.` : "No listed items need reconfirmation.";
}

export async function handleBlockerCommand(
  runtime: Runtime,
  parsed: ParsedCommand,
  deps: { insideHarness: () => boolean } = { insideHarness: () => runningInsideHarness() !== null }
): Promise<void> {
  const [action, ...rest] = parsed.positionals;
  const room = briefTarget(runtime, parsed, undefined);
  const identity = deriveCliIdentity(parsed);
  const isOperator = isOperatorShellIdentity(identity, deps.insideHarness);
  if (action === "list") {
    const blockers = runtime.commands.listBlockers({
      room_id: room.room_id,
      all: hasOption(parsed, "all"),
      viewer: { agent_id: identity.agent_id, process_metadata: identity.process_metadata, is_operator: isOperator }
    });
    printResult(parsed, { room_id: room.room_id, blockers }, () => blockers.length
      ? blockers.map(formatBlocker).join("\n")
      : "No blockers.");
    return;
  }
  if (action === "wait" && rest[0]) {
    const until = getStringOption(parsed, "until");
    if (!until) throw new Error("Specify a finite future review time with --until (e.g. 30m, 2h, 1d, or an ISO-8601 timestamp).");
    const reason = await readRoomText(parsed, rest.slice(1));
    const record = runtime.commands.recordKeeperBlockerWait(identity, {
      room_id: room.room_id,
      blocker_id: rest[0],
      until,
      reason,
      is_operator: isOperator,
      asked_operator: hasOption(parsed, "asked-operator")
    });
    printResult(parsed, record, () =>
      `Recorded explicit wait #${record.wait_id} on ${record.blocker_id} until ${record.review_at}. Blocker remains open.`);
    return;
  }
  if (action === "confirm") {
    if (!rest.length) throw new Error("Use tt blocker confirm B1 [B2 ...] or tt blocker confirm all [--in ROOM].");
    const confirmed = runtime.commands.confirmBlockers(identity, { room_id: room.room_id, blocker_ids: rest });
    printResult(parsed, { room_id: room.room_id, confirmed }, () => formatReconfirmed(confirmed));
    return;
  }
  if (action === "add") {
    const goalId = getStringOption(parsed, "goal");
    if (hasOption(parsed, "goal") && !goalId) throw new Error("--goal needs an ID such as G1.");
    const blocker = runtime.commands.addBlocker(identity, {
      room_id: room.room_id, body: await readRoomText(parsed, rest), goal_id: goalId
    });
    const goals = goalId ? [] : runtime.commands.listGoals({ room_id: room.room_id });
    const goal_hint = goals.length
      ? `Open goals: ${compactOpenItems(goals.map(goal => goal.goal_id))} — pass --goal G<N> if this blocker belongs to one.`
      : undefined;
    printResult(parsed, { ...blocker, goal_hint }, () =>
      [`Open blocker ${blocker.blocker_id}.`, goal_hint].filter(Boolean).join("\n"));
    return;
  }
  if (action === "withdraw" && rest[0]) {
    const blocker = runtime.commands.withdrawBlocker(identity, {
      room_id: room.room_id, blocker_id: rest[0], reason: await readRoomText(parsed, rest.slice(1))
    });
    printResult(parsed, blocker, () => `Withdrawn ${blocker.blocker_id}.`);
    return;
  }
  throw new Error(`Usage: ${BLOCKER_USAGE}`);
}

function declarationFile(directory: string): string {
  return path.join(directory, ROOM_DECLARATION_FILE);
}

class DeclarationExistsError extends Error {}

function validateRoomName(name: string | undefined): void {
  if (name !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new Error(`Invalid room name ${JSON.stringify(name)}: use letters, digits, '.', '_' or '-'.`);
  }
}

// The file appears complete or not at all: it is written aside and linked
// into place, so a concurrent writer or reader never sees a partial file, and
// an existing declaration is never overwritten.
function writeDeclaration(directory: string, name: string | undefined): string {
  validateRoomName(name);
  const file = declarationFile(directory);
  if (fs.existsSync(file)) throw new DeclarationExistsError(`${file} already declares a room.`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const staged = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(staged, `# Talking Stick room boundary. Commit this file to share the layout.\n${name ? `name = "${name}"\n` : ""}id = "${randomUUID()}"\n`);
  try {
    fs.linkSync(staged, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DeclarationExistsError(`${file} already declares a room.`);
    throw error;
  } finally {
    fs.rmSync(staged, { force: true });
  }
  return file;
}

export function createDeclaredRoom(runtime: Runtime, target: string, name?: string): { room: PathRoom; file: string } {
  const directory = resolveContextPath(target).canonical_context_path;
  if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${directory} is not a directory.`);
  }
  const file = writeDeclaration(directory, name);
  // Open the row now so `--in <name>` and `tt up --in` work before any join.
  let room: PathRoom;
  try {
    room = runtime.commands.openRoom({ context_path: directory });
  } catch (error) {
    fs.rmSync(file, { force: true });
    try { fs.rmdirSync(path.dirname(file)); } catch { /* .talking-stick holds other files */ }
    throw error;
  }
  return { room, file };
}

function createRoom(runtime: Runtime, parsed: ParsedCommand, target: string | undefined): void {
  const directory = resolveContextPath(target ?? process.cwd()).canonical_context_path;
  const { room, file } = createDeclaredRoom(runtime, directory, getStringOption(parsed, "name"));
  const resolved = resolveContextPath(directory);
  const result = { status: "created", declaration: file, room_id: room.room_id, room_path: resolved.room_path,
    rel_path: resolved.declaration?.rel_path ?? "", name: resolved.declaration?.name ?? path.basename(directory) };
  printResult(parsed, result, () => [
    `Declared room ${result.name} at ${directory}.`,
    `Agents that join from inside it now use this room; members of a parent room move only when they join again.`,
    `Commit ${path.relative(resolved.checkout_root ?? directory, file)} to share it.`
  ].join("\n"));
}

// Idempotent create for launchers: declares the directory unless it already
// declares a room, and returns the same room either way. It never rewrites a
// declaration, joins, or takes a lease. A name that differs from the declared
// one, or a declaration it cannot read, is an error rather than a guess.
function ensureRoom(runtime: Runtime, parsed: ParsedCommand, target: string | undefined): void {
  if (!target) throw new Error("Usage: tt room ensure <path> [--name NAME]");
  const name = getStringOption(parsed, "name");
  validateRoomName(name);
  const directory = resolveContextPath(target).canonical_context_path;
  if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${directory} is not a directory.`);
  }
  let status: "created" | "exists" = "exists";
  if (!fs.existsSync(declarationFile(directory))) {
    try {
      writeDeclaration(directory, name);
      status = "created";
    } catch (error) {
      // Another ensure declared it first; validate theirs like any other.
      if (!(error instanceof DeclarationExistsError)) throw error;
    }
  }
  const file = declarationFile(directory);
  // Content tt does not understand still declares the room, as for a join, so
  // it is only a warning. A declaration tt cannot read is an error: ensure
  // must not certify a room it cannot vouch for.
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`${file} is not a file.`);
  try {
    fs.accessSync(file, fs.constants.R_OK);
  } catch (error) {
    throw new Error(`${file} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const declared = readDeclaration(file);
  if (name !== undefined && declared.name !== name) {
    throw new Error(`${file} already declares ${declared.name ? `the room name ${JSON.stringify(declared.name)}` : "a room without a name"}, not ${JSON.stringify(name)}.`);
  }
  const resolved = resolveContextPath(directory);
  if (resolved.declaration?.directory !== directory) {
    throw new Error(`${file} does not declare a room for ${directory}.`);
  }
  const room = runtime.commands.openRoom({ context_path: directory });
  // room_path is the room's identity, keyed by the main checkout inside a
  // linked worktree; pin is the declared directory, which reopens the room.
  const result = { status, room_id: room.room_id, room_path: room.canonical_path, pin: directory, rel_path: resolved.declaration.rel_path,
    name: resolved.declaration.name ?? path.basename(directory), declaration: file,
    ...(declared.problem ? { warning: declared.problem } : {}) };
  printResult(parsed, result, () => [
    `${status === "created" ? "Declared" : "Found"} room ${result.name} at ${directory}.`,
    ...(declared.problem ? [`Warning: ${declared.problem}`] : []),
    `Pin agents to it with TT_ROOM=${result.pin}; it reopens on join after it empties.`
  ].join("\n"));
}

interface RoomListing {
  name: string;
  room_id: string;
  canonical_path: string;
  state: PathRoom["state"];
  owner: string | null;
  kind: "root" | "declared" | "legacy";
  /** This caller's room for the given path. */
  current: boolean;
  /** Live agents (not chat consoles), so a harness knows who works where. */
  agents: string[];
  keeper: RoomKeeperSummary | null;
  next_steps?: string[];
}

type ListedLostMember = Pick<LostMember, "agent_id" | "harness_name" | "process_kind" | "process_liveness" | "hook_reason" | "lost_at"> &
  { state: "dormant" | "lost"; cause: string };

/** A dormant or lost member as listings show it: still in the room's records, and able to rejoin. */
function listedLostMember(lost: LostMember): ListedLostMember {
  return { agent_id: lost.agent_id, harness_name: lost.harness_name, process_kind: lost.process_kind,
    process_liveness: lost.process_liveness, hook_reason: lost.hook_reason, lost_at: lost.lost_at,
    state: isDormant(lost) ? "dormant" : "lost", cause: describeLossCause(lost) };
}

/** One line for dormant members and one for lost ones, each only when it has any. */
function formatLostMembers(lost: readonly ListedLostMember[]): string[] {
  const list = (state: ListedLostMember["state"]) => lost.filter((member) => member.state === state)
    .map((member) => `${member.agent_id} (${formatRelativeTime(member.lost_at)}: ${describeLossCauseShort(member)})`).join(", ");
  return [["dormant", list("dormant")], ["lost, recoverable", list("lost")]]
    .filter(([, members]) => members).map(([label, members]) => `${label}: ${members}`);
}

// Read without an agent id so listing never refreshes the caller's presence
// in other rooms. A parked agent can be inactive by recency yet alive.
function liveMembers(runtime: Runtime, roomId: string): RoomMember[] {
  return runtime.commands.getRoomState({ room_id: roomId }).members
    .filter((member) => member.process_liveness !== "gone" &&
      (member.status === "active" || member.process_liveness === "alive"));
}

// Long enough to say what the room is doing; the full handoff belongs to a
// per-room read, so a host-wide listing stays small.
const HANDOFF_EXCERPT_CHARS = 160;

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > HANDOFF_EXCERPT_CHARS ? `${flat.slice(0, HANDOFF_EXCERPT_CHARS - 1)}…` : flat;
}

function roomRecoverySteps(rooms: readonly PathRoom[]): Map<string, string[]> {
  const next = new Map<string, string[]>();
  if (!rooms.some(room => room.lifecycle === "down")) return next;
  const snapshot = readServerSnapshot(resolveDataDir());
  if (snapshot.kind !== "ready") return next;
  for (const worker of snapshot.workers) {
    if (!worker.down_room_id || !worker.can_bring_room_up) continue;
    const command = downRoomRecoveryCommand(worker.worker_id);
    next.set(worker.down_room_id, [...(next.get(worker.down_room_id) ?? []), `Bring room up: ${command}`]);
  }
  return next;
}

// Every room on this host with someone in it, newest activity first, for an
// observer outside any repository. Reads only: it never joins a room.
function listHostRooms(runtime: Runtime, parsed: ParsedCommand): void {
  const counts = new Map(runtime.commands.getBlockerCounts().map(row => [row.room_id, row.count]));
  const goalCounts = new Map(runtime.commands.getGoalCounts().map(row => [row.room_id, row.count]));
  const candidates = runtime.commands.listRooms({}).rooms;
  const next = roomRecoverySteps(candidates);
  const rooms = candidates
    .filter((room) => room.state !== "closed")
    .map((room) => {
      const members = liveMembers(runtime, room.room_id);
      const lost = runtime.commands.getRoomState({ room_id: room.room_id }).lost_members ?? [];
      const activity = runtime.commands.getRoomActivity({ room_id: room.room_id });
      const handoff = activity.last_handoff;
      return {
        name: roomShortName(room),
        room_id: room.room_id,
        canonical_path: room.canonical_path,
        state: room.state,
        lifecycle: room.lifecycle,
        ...(next.has(room.room_id) ? { next_steps: next.get(room.room_id) } : {}),
        owner: room.owner,
        open_blockers: counts.get(room.room_id) ?? 0,
        open_goals: goalCounts.get(room.room_id) ?? 0,
        keeper: runtime.commands.getRoomKeeper(room.room_id),
        agents: members.filter((member) => member.session_kind !== HUMAN_CHAT_SESSION_KIND).map((member) => member.agent_id),
        consoles: members.filter((member) => member.session_kind === HUMAN_CHAT_SESSION_KIND).map((member) => member.agent_id),
        lost_members: lost.map(listedLostMember),
        // Room activity, not conversation progress: the row also changes on
        // lease renewals, and events cover messages and handoffs.
        last_activity_at: [activity.last_event_at, room.updated_at].filter((at): at is string => at !== null).sort().at(-1)!,
        last_handoff: handoff && {
          event_seq: handoff.event_seq,
          event_type: handoff.event_type,
          from_agent_id: handoff.from_agent_id,
          to_agent_id: handoff.to_agent_id,
          created_at: handoff.created_at,
          status: excerpt(handoff.handoff.status),
          next_action: excerpt(handoff.handoff.next_action)
        }
      };
    })
    .filter((room) => room.lifecycle || room.agents.length > 0 || room.consoles.length > 0 || room.lost_members.length > 0 || room.open_blockers > 0 || room.open_goals > 0)
    .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at));
  printResult(parsed, { rooms }, () => rooms.length === 0
    ? "No rooms on this host have live or lost members, open goals, or open blockers."
    : rooms.map((room) => {
      const who = [room.agents.join(", ") || "no agents", room.consoles.length > 0 ? `${room.consoles.length} console${room.consoles.length === 1 ? "" : "s"}` : null]
        .filter(Boolean).join(", ");
      const lines = [`#${room.name}  ${who}${room.owner ? `  stick=${room.owner}${room.state === "stale_owner" ? " (stale)" : ""}` : ""}  ${room.lifecycle ? `${room.lifecycle} · ` : ""}active ${formatRelativeTime(room.last_activity_at)}`,
        `  ${room.canonical_path}  ${room.room_id}`];
      for (const step of room.next_steps ?? []) lines.push(`  ${step}`);
      lines.push(...formatLostMembers(room.lost_members).map((line) => `  ${line}`));
      if (room.keeper) lines.push(`  ${formatKeeper(room.keeper)}`);
      if (room.open_goals) lines.push(`  ${room.open_goals} open goal${room.open_goals === 1 ? "" : "s"}`);
      if (room.open_blockers) lines.push(`  ${room.open_blockers} open blocker${room.open_blockers === 1 ? "" : "s"}`);
      if (room.last_handoff) {
        lines.push(`  last handoff ${formatRelativeTime(room.last_handoff.created_at)} from ${room.last_handoff.from_agent_id ?? "unknown"}: ${room.last_handoff.status}`);
      }
      return lines.join("\n");
    }).join("\n"));
}

// Bounds that keep a brief readable in one model turn. Every clipped or older
// event stays reachable: each clipped event carries a command that reads it
// whole, and `older` pages back through earlier events.
const BRIEF_DEFAULT_MESSAGES = 20;
const BRIEF_MAX_MESSAGES = 200;
const BRIEF_BODY_CHARS = 1000;
const BRIEF_NOTES = 10;
const BRIEF_GOALS = 10;
const BRIEF_EVENT_TYPES = ["message_sent", "keeper_changed", "room_closing", "room_down", "room_reopened", "room_resumed", "room_moved", "release", "pass", "takeover", "goal_added", "goal_closed", "goal_confirmed", "goal_updated", "blocker_added", "blocker_withdrawn", "blocker_confirmed", "worker_held", "pane_handoff", "room_idle_check", "room_idle_wait", "room_idle_escalated"] as const;

function clip(text: string, limit: number): { text: string; truncated: boolean } {
  return text.length > limit ? { text: `${text.slice(0, limit - 1)}…`, truncated: true } : { text, truncated: false };
}

// Explicit path syntax names a directory; anything else is a room selector,
// so `tt room brief api` never depends on what the caller's cwd contains.
function isPathSyntax(target: string): boolean {
  return target === "." || target === ".." || path.isAbsolute(target) || /^\.\.?[\\/]/.test(target);
}

// The named room, the --in/TT_ROOM room, or the caller's directory's room.
export function briefTarget(runtime: Runtime, parsed: ParsedCommand, target: string | undefined, readOnly = false): PathRoom {
  if (target !== undefined && !isPathSyntax(target)) {
    return resolveRoomSelector(runtime.commands.listRooms({ read_only: readOnly }).rooms, target);
  }
  const selected = target === undefined ? selectedRoom(runtime, parsed, process.env, { readOnly }) : null;
  if (selected) return selected;
  const directory = resolveContextPath(target ?? process.cwd()).canonical_context_path;
  const room = runtime.commands.listRooms({ context_path: directory, read_only: readOnly }).rooms.find((candidate) => candidate.state !== "closed");
  if (!room) throw new Error(`No open room covers ${directory}. Run \`tt room list --all\` to see rooms.`);
  return room;
}

function memberPresence(member: { live: boolean; process_liveness: string; worker_hold?: { reason: string } }): string {
  if (member.worker_hold) return ` (held: ${member.worker_hold.reason})`;
  return member.live ? "" : member.process_liveness === "gone" ? " (gone)" : " (inactive)";
}

// What a room is doing, for an outsider: holder, members, the latest handoff
// in full, open notes, and recent conversation. Reads only, like list --all.
function briefRoom(
  runtime: Runtime,
  parsed: ParsedCommand,
  target: string | undefined,
  deps: { insideHarness: () => boolean } = { insideHarness: () => runningInsideHarness() !== null }
): void {
  const room = briefTarget(runtime, parsed, target);
  const viewerIdentity = deriveCliIdentity(parsed);
  const isOperator = isOperatorShellIdentity(viewerIdentity, deps.insideHarness);
  const limit = Math.min(parseOptionalInteger(parsed, "limit") ?? BRIEF_DEFAULT_MESSAGES, BRIEF_MAX_MESSAGES);
  const before = parseOptionalInteger(parsed, "before");
  const state = runtime.commands.getRoomState({ room_id: room.room_id });
  const cursor = state.cursor_event_seq;
  const live = new Set(liveMembers(runtime, room.room_id).map((member) => member.agent_id));
  const activity = runtime.commands.getRoomActivity({ room_id: room.room_id });
  const notes = runtime.commands.getOpenNotes({ room_id: room.room_id, limit: BRIEF_NOTES });
  const eventTypes = [...BRIEF_EVENT_TYPES];
  // Anchored to the state snapshot so nothing past the returned cursor shows.
  const events = runtime.commands.getRecentRoomEvents({ room_id: room.room_id, limit, event_types: eventTypes,
    before_event_seq: Math.min(before ?? cursor + 1, cursor + 1) });
  const readOne = (seq: number) => `tt events --in ${room.room_id} --after ${seq - 1} --limit 1 --target any --json`;
  const recent = events.map((event) => {
    const body = event.payload?.body === undefined ? null : clip(event.payload.body, BRIEF_BODY_CHARS);
    const handoff = event.handoff
      ? { status: clip(event.handoff.status, HANDOFF_EXCERPT_CHARS), next_action: clip(event.handoff.next_action, HANDOFF_EXCERPT_CHARS) }
      : null;
    const goal = event.goal;
    const goalClip = goal?.status === "open" || goal?.status === "updated"
      ? [clip(goal.brief, BRIEF_BODY_CHARS), clip(goal.completion_criterion, BRIEF_BODY_CHARS)]
      : goal && goal.status !== "confirmed" ? [clip(goal.evidence, BRIEF_BODY_CHARS)] : [];
    // A brief shows an edit's new text only; the previous text stays in tt events.
    const clippedGoal: RoomGoalEvent | undefined = goal?.status === "open"
      ? { ...goal, brief: goalClip[0].text, completion_criterion: goalClip[1].text }
      : goal?.status === "updated"
        ? { ...goal, brief: goalClip[0].text, completion_criterion: goalClip[1].text, previous_brief: "", previous_completion_criterion: "" }
        : goal && goal.status !== "confirmed" ? { ...goal, evidence: goalClip[0].text } : goal;
    const blocker = event.blocker;
    const blockerClip = blocker && blocker.status !== "confirmed" ? clip(blocker.status === "open" ? blocker.body : blocker.reason, BRIEF_BODY_CHARS) : undefined;
    const clippedBlocker = blocker?.status === "open" ? { ...blocker, body: blockerClip!.text }
      : blocker && blocker.status !== "confirmed" ? { ...blocker, reason: blockerClip!.text } : blocker;
    const truncated = blockerClip?.truncated || body?.truncated || handoff?.status.truncated || handoff?.next_action.truncated || goalClip.some(part => part.truncated);
    return {
      event_seq: event.event_seq,
      event_type: event.event_type,
      from_agent_id: event.from_agent_id,
      to: event.to_agent_id ?? event.payload?.recipients ?? null,
      created_at: event.created_at,
      ...(body ? { body: body.text } : {}),
      ...(clippedGoal ? { goal: clippedGoal } : {}),
      ...(clippedBlocker ? { blocker: clippedBlocker } : {}),
      ...(handoff ? { status: handoff.status.text, next_action: handoff.next_action.text } : {}),
      // A visitor's question, or an answer to one (sent to the visitor, so
      // its to is null like a room message).
      ...(event.payload?.request_id ? { request_id: event.payload.request_id } : {}),
      ...(event.payload?.in_reply_to ? { in_reply_to: event.payload.in_reply_to } : {}),
      ...(event.payload?.resolves ? { resolves: event.payload.resolves } : {}),
      ...(event.payload?.keeper_alias ? { keeper_alias: event.payload.keeper_alias } : {}),
      ...(truncated ? { truncated: true, full: readOne(event.event_seq) } : {})
    };
  });
  const oldest = recent[0]?.event_seq;
  const hasOlder = oldest !== undefined && runtime.commands.getRecentRoomEvents({ room_id: room.room_id, limit: 1,
    event_types: eventTypes, before_event_seq: oldest }).length > 0;
  const goals = runtime.commands.listGoals({ room_id: room.room_id, limit: BRIEF_GOALS + 1 });
  const idleWait = runtime.commands.getRoomIdleWait(room.room_id);
  const move = runtime.commands.getRoomMove(room.room_id);
  // A member that never acknowledged its last server delivery gets nothing newer until it does.
  // Only an idle worker has passed its delivery by; a busy one may still be reading it.
  const serverState = readServerSnapshot(resolveDataDir());
  const heldByAgent = new Map((serverState.kind === "ready" ? withHeldDeliveries(serverState.workers, runtime.commands.heldDeliveries()) : [])
    .flatMap(worker => worker.held_delivery && worker.held_delivery.room_id === room.room_id ? [[worker.held_delivery.agent_id, {
      token: worker.held_delivery.token, since: worker.held_delivery.since, unread: worker.held_delivery.unread,
      note: `${heldDeliveryLabel(worker.held_delivery)}. Run ${heldDeliveryRemedy(worker.worker_id, worker.held_delivery.token)}` }] as const] : []));
  const localHost = os.hostname();
  const workerHoldByAgent = new Map<string, { worker_id: string; reason: string }>();
  if (serverState.kind === "ready") {
    const heldWorkersByKey = new Map<string, { worker_id: string; reason: string }[]>();
    for (const worker of serverState.workers) {
      if (worker.keeper || !worker.hold_reason) continue;
      const gen = worker.generation;
      const started = worker.generation_process_started_at?.trim();
      const harness = worker.harness?.trim().toLowerCase();
      if (!harness || !gen || gen.ended_at !== null || !gen.session_id || gen.pid === null || !started) continue;
      const key = JSON.stringify([localHost, harness, `harness:${gen.session_id}`, gen.pid, started]);
      const bucket = heldWorkersByKey.get(key);
      if (bucket) bucket.push({ worker_id: worker.worker_id, reason: worker.hold_reason });
      else heldWorkersByKey.set(key, [{ worker_id: worker.worker_id, reason: worker.hold_reason }]);
    }
    for (const member of state.members) {
      if (member.agent_id.startsWith("human:") || member.session_kind === HUMAN_CHAT_SESSION_KIND) continue;
      const started = member.harness_process_started_at?.trim();
      const harness = member.harness_name?.trim().toLowerCase();
      if (!harness || member.harness_host_id !== localHost || !member.harness_session_id || member.harness_pid === null || !started) continue;
      const key = JSON.stringify([member.harness_host_id, harness, member.harness_session_id, member.harness_pid, started]);
      const matches = heldWorkersByKey.get(key);
      if (matches && matches.length === 1) workerHoldByAgent.set(member.agent_id, matches[0]!);
    }
  }
  const brief = {
    name: roomShortName(room),
    room_id: room.room_id,
    canonical_path: room.canonical_path,
    state: state.room.state,
    owner: state.room.owner,
    reserved_for: state.room.reserved_for,
    lease_expires_at: state.room.lease_expires_at,
    members: state.members.map((member) => {
      const workerHold = workerHoldByAgent.get(member.agent_id);
      return {
        agent_id: member.agent_id,
        kind: member.session_kind === HUMAN_CHAT_SESSION_KIND ? "console" as const : "agent" as const,
        live: live.has(member.agent_id) && !workerHold,
        status: member.status,
        process_liveness: member.process_liveness,
        wait_intent: member.wait_intent,
        last_seen_at: member.last_seen_at,
        ...(member.invited_by ? { invited_by: member.invited_by } : {}),
        ...(workerHold ? { worker_hold: workerHold } : {}),
        ...(heldByAgent.has(member.agent_id) ? { delivery_held: heldByAgent.get(member.agent_id)! } : {})
      };
    }),
    lost_members: (state.lost_members ?? []).map(listedLostMember),
    last_handoff: activity.last_handoff,
    room_handoff: runtime.commands.roomHandoffPointer(room.room_id),
    shutdown: runtime.commands.getRoomDown(room.room_id),
    move: move && { destination: move.destination_path, completed_at: move.completed_at },
    notes: notes.notes.map((note) => ({
      note_id: note.note_id, author_agent_id: note.author_agent_id, created_at: note.created_at,
      body: clip(note.body, BRIEF_BODY_CHARS).text
    })),
    notes_total: notes.total,
    keeper: runtime.commands.getRoomKeeper(room.room_id),
    goals: goals.slice(0, BRIEF_GOALS).map(goal => ({ ...goal, brief: clip(goal.brief, BRIEF_BODY_CHARS).text,
      completion_criterion: clip(goal.completion_criterion, BRIEF_BODY_CHARS).text })),
    more_goals: goals.length > BRIEF_GOALS,
    idle_wait: idleWait,
    blockers: runtime.commands.listBlockers({
      room_id: room.room_id,
      viewer: { agent_id: viewerIdentity.agent_id, process_metadata: viewerIdentity.process_metadata, is_operator: isOperator }
    }),
    recent,
    older: hasOlder ? `tt room brief ${room.room_id} --before ${oldest} --limit ${limit} --json` : null,
    cursor_event_seq: cursor,
    updates_since: `tt events --in ${room.room_id} --after ${cursor} --target any --json`
  };
  printResult(parsed, brief, () => formatBrief(brief));
}

function formatBrief(brief: {
  name: string; canonical_path: string; room_id: string; state: string; owner: string | null; reserved_for: string | null;
  members: { agent_id: string; kind: string; live: boolean; process_liveness: string; invited_by?: string | null;
    worker_hold?: { worker_id: string; reason: string }; delivery_held?: { note: string } }[];
  lost_members: ListedLostMember[];
  last_handoff: RoomActivity["last_handoff"];
  room_handoff: ReturnType<Runtime["commands"]["roomHandoffPointer"]>;
  shutdown: ReturnType<Runtime["commands"]["getRoomDown"]>;
  move: { destination: string; completed_at: string | null } | null;
  notes: { author_agent_id: string; body: string }[]; notes_total: number;
  keeper: RoomKeeperSummary | null;
  goals: RoomGoal[];
  more_goals: boolean;
  idle_wait: ReturnType<Runtime["commands"]["getRoomIdleWait"]>;
  blockers: RoomBlocker[];
  recent: { event_seq: number; event_type: string; from_agent_id: string | null; to: unknown; created_at: string;
    body?: string; goal?: RoomGoalEvent; blocker?: RoomBlockerEvent; status?: string; next_action?: string; full?: string; request_id?: string; in_reply_to?: string; resolves?: string; keeper_alias?: string }[];
  older: string | null; updates_since: string;
}): string {
  const lines = [`#${brief.name}  ${brief.canonical_path}  ${brief.room_id}`];
  const stick = brief.owner ? `${brief.owner}${brief.state === "stale_owner" ? " (stale)" : ""}`
    : brief.reserved_for ? `nobody, reserved for ${brief.reserved_for}` : `nobody (${brief.state})`;
  lines.push(`stick: ${stick}`);
  lines.push(`members: ${brief.members.map((member) =>
    `${member.agent_id}${member.kind === "console" ? " (console)" : ""}${memberPresence(member)}${member.invited_by ? ` (invited by ${member.invited_by})` : ""}`).join(", ") || "none"}`);
  for (const member of brief.members) {
    if (member.delivery_held) lines.push(`  ${member.agent_id} · ${sanitizeChatText(member.delivery_held.note)}`);
  }
  lines.push(...formatLostMembers(brief.lost_members));
  if (brief.keeper) lines.push(formatKeeper(brief.keeper));
  if (brief.shutdown && brief.shutdown.phase !== "cancelled") lines.push(...formatRoomDown(brief.shutdown));
  if (brief.move) lines.push(`${brief.move.completed_at ? "Moved to" : "Moving to"} ${sanitizeChatText(brief.move.destination)}`);
  if (brief.room_handoff) lines.push(`${sanitizeChatText(formatRoomHandoffHeader(brief.room_handoff))} · tt handoff show ${brief.room_id}`);
  if (brief.goals.length) lines.push("", "Open goals", ...brief.goals.map(goal =>
    `  ${goal.goal_id}${goal.set_goal_id ? ` → ${goal.set_goal_id}` : ""} · opened ${formatRelativeTime(goal.created_at)} · ${sanitizeChatText(excerpt(goal.brief))}`));
  if (brief.more_goals) lines.push(`  More goals in tt goal list --in ${brief.room_id}`);
  if (brief.blockers.length) lines.push("", "Open blockers",
    ...brief.blockers.map(blocker => {
      const overdueTag = blocker.overdue
        ? ` · open ${blocker.overdue.age_label} · ${blocker.overdue.state_label}${blocker.overdue.explicit_wait?.reason ? ` — ${sanitizeChatText(blocker.overdue.explicit_wait.reason)}` : ""} · next: ${blocker.overdue.next_action}`
        : "";
      return `  ${blocker.blocker_id}${blocker.goal_id ? ` → ${blocker.goal_id}` : ""} (${sanitizeChatText(blocker.author_agent_id)})${overdueTag}  ${sanitizeChatText(blocker.body).replace(/\s+/g, " ")}`;
    }));
  if (brief.idle_wait) {
    lines.push(
      "",
      `Idle wait (${brief.idle_wait.open_goal_ids.join(", ")} awaiting ${brief.idle_wait.open_blocker_ids.join(", ")}): ${sanitizeChatText(brief.idle_wait.reason)}`
    );
  }
  const handoff = brief.last_handoff;
  if (handoff) {
    lines.push("", `last handoff ${formatRelativeTime(handoff.created_at)}, ${handoff.event_type} from ${handoff.from_agent_id ?? "unknown"}${handoff.to_agent_id ? ` to ${handoff.to_agent_id}` : ""}:`,
      `  status: ${handoff.handoff.status}`, `  next: ${handoff.handoff.next_action}`);
  }
  if (brief.notes.length > 0) {
    lines.push("", `open notes (newest ${brief.notes.length} of ${brief.notes_total}):`,
      ...brief.notes.map((note) => `  ${note.author_agent_id}: ${note.body.replace(/\s+/g, " ")}`));
  }
  if (brief.recent.length > 0) {
    lines.push("", "recent:");
    for (const event of brief.recent) {
      const to = event.in_reply_to ? `visitor (reply to request ${event.in_reply_to})`
        : Array.isArray(event.to) ? event.to.join(", ") : event.to ?? "room";
      const kind = event.request_id ? "visitor " : event.event_type === "message_sent" ? "" : `${event.event_type} `;
      const actor = event.keeper_alias ? `keeper ${sanitizeChatText(event.keeper_alias)}` : `${kind}${event.from_agent_id ?? "unknown"}`;
      lines.push(`  #${event.event_seq} ${formatRelativeTime(event.created_at)} ${actor} → ${to}${event.request_id ? ` (request ${event.request_id})` : ""}${event.resolves ? ` (resolves ${event.resolves})` : ""}`);
      const goal = event.goal;
      const goalRef = goal ? `${goal.goal_id}${goal.set_goal_id ? ` → ${goal.set_goal_id}` : ""}` : "";
      const goalText = goal?.status === "open" ? `${goalRef} · ${goal.brief}\nDone when ${goal.completion_criterion}` :
        goal?.status === "confirmed" ? `${goalRef} · reconfirmed`
        : goal?.status === "updated" ? `${goalRef} · edited · ${goal.brief}\nDone when ${goal.completion_criterion}`
        : goal ? `${goalRef} · ${goal.status} · ${goal.evidence}` : undefined;
      const blocker = event.blocker;
      const blockerText = blocker?.status === "confirmed" ? `${blocker.blocker_id} · reconfirmed`
        : blocker ? `${blocker.blocker_id} · ${blocker.status} · ${blocker.status === "open" ? blocker.body : blocker.reason}` : undefined;
      const eventText = goalText ?? blockerText;
      const text = event.body ?? (eventText ? sanitizeChatText(eventText) :
        [event.status, event.next_action && `next: ${event.next_action}`].filter(Boolean).join(" "));
      if (text.trim()) lines.push(...text.trimEnd().split("\n").map((line) => `    ${line}`));
      if (event.full) lines.push(`    (clipped; full: ${event.full})`);
    }
  }
  lines.push("");
  if (brief.older) lines.push(`older: ${brief.older}`);
  lines.push(`updates since: ${brief.updates_since}`);
  return lines.join("\n");
}

// One compact listing of the repository's rooms and who is in each, for an
// agent to read once on entry or when a task spans rooms.
function listRooms(runtime: Runtime, parsed: ParsedCommand, target: string | undefined): void {
  const resolved = resolveContextPath(target ?? process.cwd());
  // An explicit --in stays strict; a stale inherited TT_ROOM must not block
  // the discovery an agent uses to recover from it.
  let selected: PathRoom | null = null;
  try {
    selected = selectedRoom(runtime, parsed);
  } catch (error) {
    if (getStringOption(parsed, "in")) throw error;
  }
  // A room selected with --in/TT_ROOM brings its own repository (same rule as
  // chat); a keyed path absent on disk falls back to the caller's repository.
  const anchor = selected && fs.existsSync(selected.canonical_path)
    ? resolveContextPath(selected.canonical_path).workspace_root
    : resolved.workspace_root;
  const currentId = selected?.room_id ??
    runtime.commands.listRooms({ context_path: resolved.canonical_context_path }).rooms[0]?.room_id ?? null;
  const open = runtime.commands.listRooms({}).rooms
    .filter((room) => room.state !== "closed" && isWithinOrSame(room.canonical_path, anchor) &&
      !insideNestedRepository(room.canonical_path, anchor));
  const names = new Map<string, string>();
  for (const room of open) {
    const base = room.canonical_path === anchor ? "root" : roomShortName(room);
    const clash = open.some((other) => other !== room && other.canonical_path !== anchor && roomShortName(other) === base);
    names.set(room.room_id, clash ? path.relative(anchor, room.canonical_path).split(path.sep).join("/") : base);
  }
  const next = roomRecoverySteps(open);
  const rooms: RoomListing[] = open.map((room) => ({
    name: names.get(room.room_id)!,
    room_id: room.room_id,
    canonical_path: room.canonical_path,
    state: room.state,
    owner: room.owner,
    kind: room.canonical_path === anchor ? "root" as const
      : fs.existsSync(declarationFile(room.canonical_path)) ? "declared" as const : "legacy" as const,
    current: room.room_id === currentId,
    ...(next.has(room.room_id) ? { next_steps: next.get(room.room_id) } : {}),
    keeper: runtime.commands.getRoomKeeper(room.room_id),
    agents: liveMembers(runtime, room.room_id)
      .filter((member) => member.session_kind !== HUMAN_CHAT_SESSION_KIND)
      .map((member) => member.agent_id)
  }));
  printResult(parsed, { anchor, rooms }, () => rooms.length === 0
    ? `No rooms under ${anchor}.`
    : rooms.map((room) => `${room.current ? "*" : " "} #${room.name}  ${room.kind}  ${room.agents.join(", ") || "no agents"}${room.owner ? `  stick=${room.owner}` : ""}${room.keeper ? `  keeper ${room.keeper.alias}` : ""}  ${room.canonical_path}  ${room.room_id}${room.next_steps ? ` · down · ${room.next_steps.join(" · ")}` : ""}`).join("\n"));
}

// Declare an existing legacy room's directory and key the room to it, keeping
// its id, members, lease, and history.
function adoptRoom(runtime: Runtime, parsed: ParsedCommand, target: string | undefined): void {
  const directory = resolveContextPath(target ?? process.cwd()).canonical_context_path;
  const room = runtime.commands.listRooms({}).rooms.find((candidate) =>
    candidate.state !== "closed" && candidate.canonical_path === directory);
  if (!room) throw new Error(`No room exists at ${directory}. Use \`tt room list\` to find legacy rooms, or \`tt room create\`.`);
  const before = resolveContextPath(directory);
  if (before.declaration && before.declaration.directory === directory) {
    throw new Error(`${directory} is already declared.`);
  }
  const file = writeDeclaration(directory, getStringOption(parsed, "name"));
  let rekeyed: PathRoom;
  try {
    rekeyed = runtime.commands.rekeyRoomPath({ room_id: room.room_id, canonical_path: resolveContextPath(directory).room_path });
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
  printResult(parsed, { status: "adopted", room_id: room.room_id, declaration: file, canonical_path: rekeyed.canonical_path },
    () => `Adopted room ${room.room_id} at ${directory}${rekeyed.canonical_path !== directory ? ` (keyed as ${rekeyed.canonical_path})` : ""}. Commit ${file} to share it.`);
}

// Removes the declaration and deletes the room it keyed, with its events and
// notes, so later joins really do resolve to the parent. That matches the
// existing lifecycle, where the last agent leaving deletes a room. Refuses
// while any agent is still in the room.
