import type { TalkingStickCommands } from "./commands.js";
import { ProtocolError } from "./errors.js";
import { keeperOpenAlias, keeperRemoteTitle } from "./keeper-open.js";
import { listServerKeepers, renameServerKeeper } from "./keeper-server.js";
import type { DerivedIdentity } from "./identity.js";

export interface KeeperRename {
  alias: string;
  previous_alias: string;
  /** The rooms server runs it: its record follows, and its entry in Claude's session list is renamed next. */
  server_run: boolean;
  /** For a server-run keeper with Remote Control: the name Claude's session list will show once the server has carried it there. */
  remote_title: string | null;
}

/**
 * Renames a keeper everywhere shrooms names it: its registered inbox (so its
 * rooms and conversation follow), and for a keeper the rooms server runs, the
 * server's record. The CLI, chat and portal all rename through here.
 */
export function renameKeeper(dataDir: string, commands: TalkingStickCommands, operator: DerivedIdentity,
  input: { alias: string; newAlias: string; expectedInbox?: string }): KeeperRename {
  const from = input.alias.trim().toLowerCase();
  const to = keeperOpenAlias(input.newAlias);
  const registration = (previous: string, next: string) => {
    commands.renameKeeper(operator, { alias: previous, new_alias: next,
      ...(input.expectedInbox === undefined ? {} : { expected_inbox: input.expectedInbox }) });
  };
  const server = listServerKeepers(dataDir).find(keeper => keeper.alias === from);
  if (!server) {
    registration(from, to);
    return { alias: to, previous_alias: from, server_run: false, remote_title: null };
  }
  if (!commands.listKeepers().some(keeper => keeper.alias === from)) {
    // Its session is about to register under the old name; renaming now would leave the two apart.
    throw new ProtocolError("target_active", `Keeper ${from} has not registered yet. Rename it once it has.`);
  }
  const renamed = renameServerKeeper(dataDir, { alias: from, newAlias: to, actor: operator.agent_id, renameRegistration: registration });
  return { alias: to, previous_alias: from, server_run: true, remote_title: renamed.remote === "off" ? null : keeperRemoteTitle(to) };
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
