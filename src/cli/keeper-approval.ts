import { createHash } from "node:crypto";
import { detectVisitorReturnAddress } from "../native-wake.js";
import type { DerivedIdentity } from "../identity.js";
import { approvalErrorReason, requestKeeperApproval, type ApprovalPrompter } from "../keeper-approval.js";
import type { KeeperApprovalResult, PendingKeeperApproval } from "../types.js";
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
  const proposed = alias ?? `${identity.process_metadata.harness_name}-${createHash("sha256")
    .update(endpoint.harness_session_id).digest("hex").slice(0, 12)}`;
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
