import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveDataDir } from "../config.js";
import { ProtocolError } from "../errors.js";
import { createChatIdentity } from "../identity.js";
import { ROOM_DECLARATION_FILE, resolveContextPath } from "../path-resolution.js";
import { checkRoomCloseRefusal, closeNote, closePortalRoom, detachPortalForeignMember, isActiveRoomCloseWorker, roomCloseFingerprint, roomCloseWorkerScope } from "../portal/room-management.js";
import { getForeignHostedWorkers, resolveForeignHostedMembers } from "../portal/foreign-hosted.js";
import { roomResolver, workerBelongsToRoom } from "../seat-census.js";
import { readServerSnapshot } from "../server/snapshot.js";
import { sanitizeChatText } from "./chat-format.js";
import { deriveCliIdentity } from "./identity.js";
import { printResult } from "./output.js";
import { getStringOption, hasOption, type ParsedCommand } from "./parser.js";
import { resolveRoomSelector, RoomSelectorError, roomShortName } from "./room-selector.js";
import type { Runtime } from "./runtime.js";

function resolveTarget(runtime: Runtime, target?: string) {
  const rooms = runtime.commands.listRooms({ read_only: true, include_archived: true }).rooms;
  if (target) {
    try {
      const room = resolveRoomSelector(rooms, target);
      const file = path.join(room.canonical_path, ROOM_DECLARATION_FILE);
      return { room, file: fs.existsSync(file) ? file : undefined };
    } catch (error) {
      // Preserve path resolution for real directories (including linked worktrees),
      // but never turn an unmatched name or a missing path into a parent-room operation.
      if (!(error instanceof RoomSelectorError) || error.reason !== "not_found" ||
          (!fs.existsSync(path.resolve(target)) && !path.isAbsolute(target))) throw error;
      if (!fs.existsSync(path.resolve(target))) {
        const room = rooms.find(room => room.canonical_path === resolveContextPath(target).canonical_context_path);
        if (room) return { room, file: undefined };
        throw error;
      }
    }
  }
  const resolved = resolveContextPath(target ?? process.cwd());
  const room = rooms.find(room => room.canonical_path === resolved.room_path);
  const file = resolved.declaration ? path.join(resolved.declaration.directory, ROOM_DECLARATION_FILE) : undefined;
  return { room, file };
}

function removeDeclaration(file: string): void {
  fs.unlinkSync(file);
  try { fs.rmdirSync(path.dirname(file)); } catch { /* .talking-stick can contain other files */ }
}

export async function handleRoomClose(runtime: Runtime, parsed: ParsedCommand, action: "archive" | "remove",
  target: string | undefined, rest: readonly string[]): Promise<void> {
  if ((action === "archive" && !target) || rest.length || hasOption(parsed, "agent")) {
    throw new Error(`Usage: tt room ${action} ${action === "archive" ? "<room>" : "[room]"} [--confirm TOKEN] (no --agent)`);
  }
  const supplied = getStringOption(parsed, "confirm");
  if (!supplied && hasOption(parsed, "confirm")) throw new Error("--confirm needs the token shown in the preview.");
  const { room, file } = resolveTarget(runtime, target);
  const declaration = action === "remove" ? file : undefined;
  if (!room) {
    if (!declaration || supplied) throw new Error("No matching room. Run `tt room list --all` or `tt room list --archived`.");
    removeDeclaration(declaration);
    return printResult(parsed, { status: "removed", declaration, retired_room_id: null },
      () => `Removed ${declaration}. New joins use the parent room.`);
  }

  const { commands } = runtime;
  const operator = deriveCliIdentity(parsed);
  commands.checkRoomCloseOperator(room.room_id, operator);
  const dataDir = resolveDataDir();
  const snapshot = readServerSnapshot(dataDir);
  if (snapshot.kind !== "none" && snapshot.kind !== "ready") {
    throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before closing this room.");
  }
  const all = snapshot.kind === "ready" ? snapshot.workers : [];
  const foreignWorkerRecords = snapshot.kind === "ready" ? getForeignHostedWorkers(snapshot) : null;
  const resolve = roomResolver(context_path => commands.peekRoomForPath({ context_path }));
  const workers = all.filter(worker => !worker.keeper && workerBelongsToRoom(worker.cwd, room.canonical_path, resolve))
    .map(roomCloseWorkerScope);
  const workerIds = new Set(workers.map(worker => worker.worker_id));
  const others = commands.roomCloseMembers(room.room_id, workerIds);
  const audience = commands.roomCloseAudience(room.room_id);
  const then = action === "archive" ? "archive" : "delete";
  checkRoomCloseRefusal(commands, room.room_id, then);
  const foreignHosted = foreignWorkerRecords !== null
    ? resolveForeignHostedMembers(commands.inspectForeignHostedCandidates(room.room_id), foreignWorkerRecords, room.canonical_path, resolve)
    : new Map();
  const detachableForeign = then === "archive"
    ? [...foreignHosted.values()].filter(proof => proof.close_disabled_reason === null).sort((a, b) => a.agent_id.localeCompare(b.agent_id))
    : [];
  const detachableIds = new Set(detachableForeign.map(proof => proof.agent_id));
  if (then === "delete" && foreignHosted.size > 0) {
    throw new ProtocolError("target_active",
      "Detach hosted members before deleting this room, or use tt room archive to detach and keep history.");
  }
  const detachedScopes = detachableForeign.map(proof => ({
    agent_id: proof.agent_id, joined_at: proof.joined_at, owner_room_id: proof.owner_room_id, fence: proof.fence
  }));
  const discarded = then === "delete" ? commands.roomCloseOpen(room.room_id) : [];
  const name = roomShortName(room);
  const members = roomCloseFingerprint(workers, others, discarded, room.archived_at ?? null, detachedScopes);
  const declarationBytes = declaration ? fs.readFileSync(declaration, "utf8") : null;
  const confirmation = createHash("sha256").update(JSON.stringify([
    room.room_id, room.canonical_path, name, then, members, declaration, declarationBytes
  ])).digest("hex").slice(0, 24);
  const hasLive = workers.some(isActiveRoomCloseWorker) || detachableForeign.length > 0 || audience.some(member => member.live);
  if (supplied && supplied !== confirmation) {
    throw new Error("Confirmation no longer matches this room. Run the command again without --confirm to see the current scope.");
  }
  if (!supplied && (hasLive || discarded.length)) {
    const leaving = closeNote(workers.map(worker => ({
      label: audience.find(member => member.worker_id === worker.worker_id)?.label ?? worker.worker_id,
      running: worker.run !== null, active: isActiveRoomCloseWorker(worker)
    })), others, then === "archive", detachableForeign);
    const note = then === "archive" ? "Keeps history. Restore brings the room back."
      : `${discarded.length ? `Discards open work (${discarded.join(", ")}). ` : ""}Deletes history for good.${declaration ? " Removes room.toml." : ""} Other folder files stay.`;
    const command = `tt room ${action} ${room.room_id} --confirm ${confirmation}`;
    return printResult(parsed, { status: "confirmation_required", room_id: room.room_id, confirmation, command, note: leaving + note },
      () => `${then === "archive" ? "Archive" : "Delete"} ${sanitizeChatText(name)}?\n${sanitizeChatText(leaving + note)}\nConfirm: ${command}`);
  }

  // A dead-room or detach-only cleanup needs no observer and can work after the folder is gone.
  // For notices to living members use the same observer sender as the portal.
  const observer = audience.some(member => member.live && !detachableIds.has(member.agent_id)) && !room.archived_at ? createChatIdentity() : undefined;
  let result;
  try {
    if (observer) commands.joinPath(observer, { room_id: room.room_id, context_path: room.canonical_path });
    result = await closePortalRoom(commands, dataDir, { operator, observer }, { room_id: room.room_id, name, then, members },
      { inactiveOnly: !supplied });
  } finally {
    if (observer) {
      try { commands.leaveRoom(observer, { room_id: room.room_id }); } catch (error) {
        if (!(error instanceof ProtocolError) || !["room_not_found", "unknown_member"].includes(error.code)) throw error;
      }
    }
  }
  let removedDeclaration: string | null = null;
  let declarationNote = "";
  if (declaration) {
    try {
      if (fs.readFileSync(declaration, "utf8") === declarationBytes) {
        removeDeclaration(declaration);
        removedDeclaration = declaration;
      } else declarationNote = "The declaration changed and was left untouched.";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        declarationNote = `The room was deleted, but its declaration could not be removed: ${(error as Error).message}`;
      }
    }
  }
  const output = then === "archive"
    ? { ...commands.getRoomState({ room_id: room.room_id, read_only: true }).room, ...result, status: "archived" }
    : { ...result, status: "removed", retired_room_id: room.room_id, declaration: removedDeclaration,
      ...(declarationNote ? { declaration_note: declarationNote } : {}) };
  printResult(parsed, output, () => [
    `${then === "archive" ? "Archived" : "Deleted"} ${sanitizeChatText(name)}.`,
    ...result.members.map(member => `- ${sanitizeChatText(member.label)}: ${member.result}${member.told ? ` (${member.told})` : ""}.`),
    ...(result.note ? [sanitizeChatText(result.note)] : []),
    ...(removedDeclaration ? [`Removed ${removedDeclaration}. New joins use the parent room.`] : []),
    ...(declarationNote ? [sanitizeChatText(declarationNote)] : [])
  ].join("\n"));
}

export async function handleRoomDetach(runtime: Runtime, parsed: ParsedCommand,
  target: string | undefined, rest: readonly string[]): Promise<void> {
  const [agentId, ...extra] = rest;
  if (!target || !agentId || extra.length || hasOption(parsed, "agent")) {
    throw new Error("Usage: tt room detach <room> <agent_id> [--confirm TOKEN] (no --agent)");
  }
  const supplied = getStringOption(parsed, "confirm");
  if (!supplied && hasOption(parsed, "confirm")) throw new Error("--confirm needs the token shown in the preview.");
  const { room } = resolveTarget(runtime, target);
  if (!room) throw new Error("No matching room. Run `tt room list --all`.");

  const { commands } = runtime;
  const operator = deriveCliIdentity(parsed);
  commands.checkRoomCloseOperator(room.room_id, operator);
  const dataDir = resolveDataDir();
  const snapshot = readServerSnapshot(dataDir);
  const foreignWorkerRecords = snapshot.kind === "ready" ? getForeignHostedWorkers(snapshot) : null;
  if (snapshot.kind !== "ready" || !foreignWorkerRecords) {
    throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before detaching this member.");
  }
  const resolve = roomResolver(context_path => commands.peekRoomForPath({ context_path }));
  const foreignHosted = resolveForeignHostedMembers(
    commands.inspectForeignHostedCandidates(room.room_id),
    foreignWorkerRecords,
    room.canonical_path,
    resolve
  );
  const proof = foreignHosted.get(agentId);
  if (!proof) {
    throw new ProtocolError("target_active",
      `${agentId} is not proven as a live member hosted by another active room. Nothing was detached.`);
  }
  if (proof.detach_disabled_reason) {
    throw new ProtocolError("target_active", `${proof.detach_disabled_reason}. Nothing was detached.`);
  }
  const name = roomShortName(room);
  const confirmation = createHash("sha256").update(JSON.stringify([
    "detach", room.room_id, proof.agent_id, proof.joined_at, proof.owner_room_id, proof.fence
  ])).digest("hex").slice(0, 24);
  if (supplied && supplied !== confirmation) {
    throw new Error("Confirmation no longer matches this member. Run the command again without --confirm to see the current scope.");
  }
  if (!supplied) {
    const note = `Detaches ${proof.label} (${proof.agent_id}) from ${name} only. Its worker (${proof.worker_id}) stays running in ${proof.owner_room_name}.`;
    const command = `tt room detach ${room.room_id} ${proof.agent_id} --confirm ${confirmation}`;
    return printResult(parsed, {
      status: "confirmation_required", room_id: room.room_id, agent_id: proof.agent_id,
      owner_room_id: proof.owner_room_id, owner_room_name: proof.owner_room_name, worker_id: proof.worker_id,
      confirmation, command, note
    }, () => `Detach ${sanitizeChatText(proof.label)} from ${sanitizeChatText(name)}?\n${sanitizeChatText(note)}\nConfirm: ${command}`);
  }
  const result = detachPortalForeignMember(commands, dataDir, operator, {
    room_id: room.room_id, agent_id: proof.agent_id, joined_at: proof.joined_at,
    owner_room_id: proof.owner_room_id, fence: proof.fence
  });
  printResult(parsed, { ...result, status: "detached" }, () =>
    `Detached ${sanitizeChatText(proof.label)} from ${sanitizeChatText(name)}. Worker ${sanitizeChatText(result.worker_id)} stays running in ${sanitizeChatText(result.owner_room_name)}.`);
}
