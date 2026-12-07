import type { TalkingStickCommands } from "./commands.js";
import { ProtocolError } from "./errors.js";
import { keeperOpenAlias, keeperRemoteTitle } from "./keeper-open.js";
import { renameKeeperRecord } from "./keeper-server.js";
import type { DerivedIdentity } from "./identity.js";

export interface KeeperRename {
  alias: string;
  previous_alias: string;
  /** The renamed registration's own conversation token: what a notice about the rename is addressed to. */
  inbox: string;
  /** The rooms server runs it: its record follows, and its entry in Claude's session list is renamed next. */
  server_run: boolean;
  /** For a server-run keeper with Remote Control: the name Claude's session list will show once the server has carried it there. */
  remote_title: string | null;
}

/**
 * Renames a keeper everywhere shrooms names it. The registered inbox is the
 * keeper's name, so its rooms and conversation follow; the record of a keeper
 * the rooms server runs is a copy that follows it. The CLI, chat and portal
 * all rename through here.
 */
export function renameKeeper(dataDir: string, commands: TalkingStickCommands, operator: DerivedIdentity,
  input: { alias: string; newAlias: string; expectedInbox?: string }): KeeperRename {
  const to = keeperOpenAlias(input.newAlias);
  let renamed: { alias: string; previous_alias: string; conversation_inbox: string } | undefined;
  const server = renameKeeperRecord(dataDir, { alias: input.alias, newAlias: to, actor: operator.agent_id,
    renameRegistration: (previous, next) => {
      renamed = commands.renameKeeper(operator, { alias: previous, new_alias: next,
        ...(input.expectedInbox === undefined ? {} : { expected_inbox: input.expectedInbox }) });
    } });
  if (!renamed) throw new ProtocolError("keeper_not_found", "No registered keeper matches that alias.");
  return { alias: renamed.alias, previous_alias: renamed.previous_alias, inbox: renamed.conversation_inbox, server_run: server !== null,
    remote_title: server && server.remote !== "off" ? keeperRemoteTitle(renamed.alias) : null };
}

/** delivered: its inbox took the notice. queued: on its way. unsent: held, refused or not sent at all. */
export type KeeperRenameNotice = "delivered" | "queued" | "unsent";

/**
 * Tells the keeper's own session its new name, addressed to the registration that was renamed and to
 * nothing that has taken the name since. Only a delivery its inbox took counts as told.
 */
export async function tellRenamedKeeper(commands: TalkingStickCommands, operator: DerivedIdentity, rename: KeeperRename): Promise<KeeperRenameNotice> {
  try {
    const sent = await commands.messageKeeper(operator, { alias: rename.alias, body: keeperRenameNotice(rename), expected_inbox: rename.inbox });
    return sent.delivery_status === "delivered" || sent.delivery_status === "queued" ? sent.delivery_status : "unsent";
  } catch {
    return "unsent";
  }
}

/** One line for the operator on whether the keeper's session knows its new name. */
export function keeperRenameNoticeLine(notice: KeeperRenameNotice): string {
  return notice === "delivered" ? "The keeper has been told its new name."
    : notice === "queued" ? "A note with its new name is on its way to the keeper; its conversation shows when it arrives."
      : "The keeper could not be told its new name right now; tell it when its session is back.";
}

/** What to tell the keeper's own session, so it uses its new name from now on. */
export function keeperRenameNotice(rename: Pick<KeeperRename, "alias" | "previous_alias">): string {
  return `The operator renamed this keeper from ${rename.previous_alias} to ${rename.alias}. ` +
    `You are the same session with the same rooms. Use ${rename.alias} as your keeper name from now on, ` +
    `for example in \`rooms keeper register ${rename.alias}\`.`;
}

/** One or two lines for the operator about what a rename did and what is still to follow. */
export function keeperRenameLines(rename: KeeperRename): string[] {
  return [
    `Keeper ${rename.previous_alias} is now ${rename.alias}. Its rooms and conversation are unchanged.`,
    ...(rename.server_run && rename.remote_title
      ? [`The server renames its entry in Claude's session list to "${rename.remote_title}" within a minute; rooms keeper list says if Claude would not.`]
      : rename.server_run ? [] : ["Its own session keeps the title it has in its app; shrooms cannot change that."])
  ];
}
