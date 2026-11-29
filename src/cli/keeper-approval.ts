import { createHash } from "node:crypto";
import { detectVisitorReturnAddress } from "../native-wake.js";
import type { DerivedIdentity } from "../identity.js";
import { approvalErrorReason, requestKeeperApproval, type ApprovalPrompter } from "../keeper-approval.js";
import type { KeeperApprovalResult, PendingKeeperApproval, SetKeeperOutcome } from "../types.js";
import { hasOption, type ParsedCommand } from "./parser.js";
import { sanitizeChatText } from "./chat-format.js";
import { resolveCliIdentity } from "./identity.js";
import type { Runtime } from "./runtime.js";

export async function fulfillKeeperApproval(
  pending: PendingKeeperApproval,
  fallback: string,
  prompt: ApprovalPrompter
): Promise<KeeperApprovalResult> {
  const outcome = await Promise.resolve().then(() => prompt(pending.request)).catch(error => ({
    decision: "unavailable" as const, reason: `The approval prompt failed. ${approvalErrorReason(error)}`
  }));
  const decision = typeof outcome === "string" ? outcome : outcome.decision;
  if (decision === "declined") {
    try { pending.rememberDecline?.(); }
    catch (error) { return changedApproval(error); }
    return { keeper_approval: "declined", keeper_message: "Keeper approval declined." };
  }
  if (decision !== "approved") {
    const reason = typeof outcome !== "string" ? outcome.reason : decision === "timed_out"
      ? "Browser approval timed out." : "The approval prompter reported that it is unavailable.";
    try { pending.registerForManualApproval?.(); }
    catch (error) {
      const changed = changedApproval(error);
      return { ...changed, keeper_message: `${reason} ${changed.keeper_message}` };
    }
    return { keeper_approval: "needs_operator",
      keeper_message: `Operator approval needed. ${reason} ${fallback}` };
  }
  try {
    const inbox = pending.commit();
    return { keeper_approval: "approved", keeper_message: `Approved keeper ${inbox.alias}.` };
  } catch (error) {
    return changedApproval(error);
  }
}

function changedApproval(error: unknown): KeeperApprovalResult {
  return { keeper_approval: "changed", keeper_message: `Keeper approval did not apply. ${error instanceof Error ? error.message : String(error)} Repeat the approval request.` };
}

/** The alias an automatic request registers: one per native session. */
function automaticKeeperAlias(identity: DerivedIdentity, harnessSessionId: string): string {
  return `${identity.process_metadata.harness_name}-${createHash("sha256").update(harnessSessionId).digest("hex").slice(0, 12)}`;
}

export async function approveRoomKeeper(
  runtime: Runtime,
  roomId: string,
  identity: DerivedIdentity,
  env: NodeJS.ProcessEnv,
  alias?: string,
  prompt?: ApprovalPrompter
): Promise<KeeperApprovalResult | undefined> {
  const endpoint = detectVisitorReturnAddress(env, identity);
  if (!endpoint || !identity.process_metadata.harness_name || !endpoint.harness_session_id?.startsWith("harness:")) {
    if (alias !== undefined) throw new Error("Request approval from your own native harness session.");
    return undefined;
  }
  const automatic = alias === undefined;
  const proposed = alias ?? automaticKeeperAlias(identity, endpoint.harness_session_id);
  const designation = runtime.commands.prepareKeeperDesignation({
    room_id: roomId, alias: proposed, agent_id: identity.agent_id, endpoint, automatic
  });
  if (!("request" in designation)) {
    if (designation.preserved) {
      return { keeper_approval: "preserved", keeper_message:
        `Keeping designated keeper ${designation.preserved}. The operator can replace it with tt keeper set <alias> --in ${roomId}.` };
    }
    const prior = designation.prior;
    if (!prior) return undefined;
    const command = `tt keeper set ${prior.alias} --in ${roomId}`;
    if (prior.status === "declined") {
      return { keeper_approval: "declined", keeper_message:
        `Keeper approval was already declined. Run ${command} explicitly to request it again.` };
    }
    if (prior.status === "requested") {
      return { keeper_approval: "pending", keeper_message:
        `An automatic keeper request was already made. Run ${command} explicitly if a new request is needed.` };
    }
    return { keeper_approval: "needs_operator", keeper_message: prior.registered
      ? `Operator approval needed. Run ${command} from the operator shell.`
      : `Run ${command} explicitly to request keeper approval again.` };
  }
  const fallback = `Run tt keeper set ${designation.request.caller.alias} --in ${roomId} from the operator shell.`;
  return fulfillKeeperApproval(designation, fallback, prompt ?? (request => requestKeeperApproval(request, env, { onOpened: () => {
    const room = request.rooms[0];
    process.stderr.write(`[${automatic ? "rooms launch" : "tt keeper"}] ${automatic ? "Launch is complete. " : ""}Waiting for browser approval to designate ${request.caller.alias} for ${sanitizeChatText(room.canonical_path)}.\n`);
  } })));
}

export async function approveKeeperAfterLaunch(
  runtime: Runtime,
  parsed: ParsedCommand,
  roomId: string,
  env: NodeJS.ProcessEnv,
  prompt?: ApprovalPrompter
): Promise<KeeperApprovalResult | undefined> {
  if (hasOption(parsed, "print") || hasOption(parsed, "agent")) return undefined;
  try {
    const identity = resolveCliIdentity(parsed, env).identity;
    if (!identity.process_metadata.harness_name) return undefined;
    return await approveRoomKeeper(runtime, roomId, identity, env, undefined, prompt);
  } catch (error) {
    return { keeper_approval: "needs_operator",
      keeper_message: `Launched without a keeper change. ${error instanceof Error ? error.message : String(error)}` };
  }
}

export type SetKeeperApprovalResult = KeeperApprovalResult & { set_keeper?: SetKeeperOutcome };

export function setKeeperCommand(alias: string, setName: string): string {
  return `rooms keeper set ${alias} --set ${setName}`;
}

const folders = (count: number) => `${count} ${count === 1 ? "folder" : "folders"}`;

/** What a set-wide approval did, room by room, in a few lines. */
export function describeSetKeeperOutcome(outcome: SetKeeperOutcome, pendingNew = false): string {
  const of = (action: string) => outcome.folders.filter((folder) => folder.action === action);
  const designated = of("designated");
  const lines = designated.length
    ? [`Designated keeper ${outcome.alias} for ${designated.length} ${designated.length === 1 ? "room" : "rooms"} of set ${outcome.set_name}: ${designated.map((folder) => sanitizeChatText(folder.canonical_path)).join(", ")}.`]
    : [];
  const kept = of("kept");
  if (kept.length) {
    lines.push(`Left unchanged (another keeper): ${kept.map((folder) => `${sanitizeChatText(folder.canonical_path)} (${sanitizeChatText(folder.keeper_alias ?? "")})`).join(", ")}.`);
  }
  const member = of("member");
  if (member.length) lines.push(`Skipped (${outcome.alias} is a member there): ${member.map((folder) => sanitizeChatText(folder.canonical_path)).join(", ")}.`);
  const waiting = of("not_open").filter((folder) => folder.approved || !pendingNew);
  if (waiting.length) lines.push(`${folders(waiting.length)} not open yet; ${waiting.length === 1 ? "it gets" : "they get"} the keeper on a later rooms up ${outcome.set_name}.`);
  return lines.join("\n") || `No room of set ${outcome.set_name} changed keeper.`;
}

/**
 * One approval for every room of a saved set. Without `alias` it is the
 * automatic request after a set launch: asked at most once per set start and
 * native session for each roster, never per room.
 */
export async function approveSetKeeper(
  runtime: Runtime,
  setName: string,
  identity: DerivedIdentity,
  env: NodeJS.ProcessEnv,
  alias?: string,
  prompt?: ApprovalPrompter
): Promise<SetKeeperApprovalResult | undefined> {
  const endpoint = detectVisitorReturnAddress(env, identity);
  if (!endpoint || !identity.process_metadata.harness_name || !endpoint.harness_session_id?.startsWith("harness:")) {
    if (alias !== undefined) throw new Error("Request approval from your own native harness session.");
    return undefined;
  }
  const automatic = alias === undefined;
  const prepared = runtime.commands.prepareSetKeeperDesignation({
    set_name: setName, alias: alias ?? automaticKeeperAlias(identity, endpoint.harness_session_id),
    agent_id: identity.agent_id, endpoint, automatic
  });
  const outcome = prepared.outcome;
  const designatedNow = outcome.folders.some((folder) => folder.action === "designated");
  const withOutcome = (result: KeeperApprovalResult): SetKeeperApprovalResult => ({
    ...result, keeper_message: designatedNow && prepared.kind !== "covered"
      ? `${describeSetKeeperOutcome(outcome, true)}\n${result.keeper_message}` : result.keeper_message,
    set_keeper: outcome
  });
  if (prepared.kind === "covered") {
    const detail = describeSetKeeperOutcome(outcome);
    return { keeper_approval: "covered", set_keeper: outcome, keeper_message:
      `Keeper ${outcome.alias} is already approved for every folder of set ${setName}.${detail.startsWith("No room") ? "" : `\n${detail}`}` };
  }
  if (prepared.kind === "preserved") {
    return withOutcome({ keeper_approval: "preserved", keeper_message: prepared.holder
      ? `Keeping set keeper ${prepared.holder} for set ${setName}. The operator can replace it with ${setKeeperCommand("<alias>", setName)}.`
      : `No folder of set ${setName} could get keeper ${outcome.alias}; nothing was requested. ${describeSetKeeperOutcome(outcome)}` });
  }
  const command = setKeeperCommand(prepared.kind === "prior" ? prepared.alias : prepared.pending.request.caller.alias, setName);
  if (prepared.kind === "prior") {
    const message = prepared.status === "declined"
      ? `Set keeper approval was already declined for these folders. Run ${command} explicitly to request it again.`
      : prepared.status === "requested"
        ? `An automatic set keeper request was already made. Run ${command} explicitly if a new request is needed.`
        : prepared.registered ? `Operator approval needed. Run ${command} from the operator shell.`
          : `Run ${command} explicitly to request set keeper approval again.`;
    return withOutcome({ keeper_approval: prepared.status === "declined" ? "declined"
      : prepared.status === "requested" ? "pending" : "needs_operator", keeper_message: message });
  }
  const { pending } = prepared;
  const count = pending.request.set?.folders.length ?? 0;
  const result = await fulfillKeeperApproval(pending, `Run ${command} from the operator shell.`,
    prompt ?? (request => requestKeeperApproval(request, env, { onOpened: () => {
      process.stderr.write(`[${automatic ? "rooms launch" : "tt keeper"}] ${automatic ? "Launch is complete. " : ""}Waiting for browser approval to designate ${request.caller.alias} for the ${folders(count)} of set ${setName}.\n`);
    } })));
  if (result.keeper_approval === "approved" && pending.outcome) {
    return { ...result, set_keeper: pending.outcome,
      keeper_message: `Approved keeper ${pending.outcome.alias} for set ${setName}.\n${describeSetKeeperOutcome(pending.outcome)}` };
  }
  return withOutcome(result);
}

/** The automatic request after `rooms up <set>` or `rooms invite --in <set>`, once the launches are done. */
export async function approveSetKeeperAfterLaunch(
  runtime: Runtime,
  parsed: ParsedCommand,
  setName: string,
  env: NodeJS.ProcessEnv,
  prompt?: ApprovalPrompter
): Promise<SetKeeperApprovalResult | undefined> {
  if (hasOption(parsed, "print") || hasOption(parsed, "agent")) return undefined;
  try {
    const identity = resolveCliIdentity(parsed, env).identity;
    if (!identity.process_metadata.harness_name) return undefined;
    return await approveSetKeeper(runtime, setName, identity, env, undefined, prompt);
  } catch (error) {
    return { keeper_approval: "needs_operator",
      keeper_message: `Launched without a keeper change. ${error instanceof Error ? error.message : String(error)}` };
  }
}
