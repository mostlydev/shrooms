import { createHash } from "node:crypto";
import { detectVisitorReturnAddress } from "../native-wake.js";
import type { DerivedIdentity } from "../identity.js";
import { approvalErrorReason, requestOverseerApproval, type ApprovalPrompter } from "../overseer-approval.js";
import type { OverseerApprovalResult, PendingOverseerApproval } from "../types.js";
import { hasOption, type ParsedCommand } from "./parser.js";
import { sanitizeChatText } from "./chat-format.js";
import { resolveCliIdentity } from "./identity.js";
import type { Runtime } from "./runtime.js";

export async function fulfillOverseerApproval(
  pending: PendingOverseerApproval,
  fallback: string,
  prompt: ApprovalPrompter
): Promise<OverseerApprovalResult> {
  const outcome = await Promise.resolve().then(() => prompt(pending.request)).catch(error => ({
    decision: "unavailable" as const, reason: `The approval prompt failed. ${approvalErrorReason(error)}`
  }));
  const decision = typeof outcome === "string" ? outcome : outcome.decision;
  if (decision === "declined") {
    try { pending.rememberDecline?.(); }
    catch (error) { return changedApproval(error); }
    return { overseer_approval: "declined", overseer_message: "Overseer approval declined." };
  }
  if (decision !== "approved") {
    const reason = typeof outcome !== "string" ? outcome.reason : decision === "timed_out"
      ? "Browser approval timed out." : "The approval prompter reported that it is unavailable.";
    try { pending.registerForManualApproval?.(); }
    catch (error) {
      const changed = changedApproval(error);
      return { ...changed, overseer_message: `${reason} ${changed.overseer_message}` };
    }
    return { overseer_approval: "needs_operator",
      overseer_message: `Operator approval needed. ${reason} ${fallback}` };
  }
  try {
    const inbox = pending.commit();
    return { overseer_approval: "approved", overseer_message: `Approved overseer ${inbox.alias}.` };
  } catch (error) {
    return changedApproval(error);
  }
}

function changedApproval(error: unknown): OverseerApprovalResult {
  return { overseer_approval: "changed", overseer_message: `Overseer approval did not apply. ${error instanceof Error ? error.message : String(error)} Repeat the approval request.` };
}

export async function approveRoomOverseer(
  runtime: Runtime,
  roomId: string,
  identity: DerivedIdentity,
  env: NodeJS.ProcessEnv,
  alias?: string,
  prompt?: ApprovalPrompter
): Promise<OverseerApprovalResult | undefined> {
  const endpoint = detectVisitorReturnAddress(env, identity);
  if (!endpoint || !identity.process_metadata.harness_name || !endpoint.harness_session_id?.startsWith("harness:")) {
    if (alias !== undefined) throw new Error("Request approval from your own native harness session.");
    return undefined;
  }
  const automatic = alias === undefined;
  const proposed = alias ?? `${identity.process_metadata.harness_name}-${createHash("sha256")
    .update(endpoint.harness_session_id).digest("hex").slice(0, 12)}`;
  const designation = runtime.commands.prepareOverseerDesignation({
    room_id: roomId, alias: proposed, agent_id: identity.agent_id, endpoint, automatic
  });
  if (!("request" in designation)) {
    if (designation.preserved) {
      return { overseer_approval: "preserved", overseer_message:
        `Keeping designated overseer ${designation.preserved}. The operator can replace it with tt overseer set <alias> --in ${roomId}.` };
    }
    const prior = designation.prior;
    if (!prior) return undefined;
    const command = `tt overseer set ${prior.alias} --in ${roomId}`;
    if (prior.status === "declined") {
      return { overseer_approval: "declined", overseer_message:
        `Overseer approval was already declined. Run ${command} explicitly to request it again.` };
    }
    if (prior.status === "requested") {
      return { overseer_approval: "pending", overseer_message:
        `An automatic overseer request was already made. Run ${command} explicitly if a new request is needed.` };
    }
    return { overseer_approval: "needs_operator", overseer_message: prior.registered
      ? `Operator approval needed. Run ${command} from the operator shell.`
      : `Run ${command} explicitly to request overseer approval again.` };
  }
  const fallback = `Run tt overseer set ${designation.request.caller.alias} --in ${roomId} from the operator shell.`;
  return fulfillOverseerApproval(designation, fallback, prompt ?? (request => requestOverseerApproval(request, env, { onOpened: () => {
    const room = request.rooms[0];
    process.stderr.write(`[${automatic ? "rooms launch" : "tt overseer"}] ${automatic ? "Launch is complete. " : ""}Waiting for browser approval to designate ${request.caller.alias} for ${sanitizeChatText(room.canonical_path)}.\n`);
  } })));
}

export async function approveOverseerAfterLaunch(
  runtime: Runtime,
  parsed: ParsedCommand,
  roomId: string,
  env: NodeJS.ProcessEnv,
  prompt?: ApprovalPrompter
): Promise<OverseerApprovalResult | undefined> {
  if (hasOption(parsed, "print") || hasOption(parsed, "agent")) return undefined;
  try {
    const identity = resolveCliIdentity(parsed, env).identity;
    if (!identity.process_metadata.harness_name) return undefined;
    return await approveRoomOverseer(runtime, roomId, identity, env, undefined, prompt);
  } catch (error) {
    return { overseer_approval: "needs_operator",
      overseer_message: `Launched without an overseer change. ${error instanceof Error ? error.message : String(error)}` };
  }
}
