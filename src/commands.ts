import { pruneKeeperBatch } from "./codex-keeper-queue.js";
import type { RoomHandoffLogbook } from "./room-handoff.js";
import os from "node:os";
import { ProtocolError } from "./errors.js";
import { recordManagedGuard } from "./server/membership-gc.js";
import type { MessageAttachment } from "./attachments.js";
import { detectNativeWakeEndpoints, detectVisitorReturnAddress } from "./native-wake.js";
import { TalkingStickService, type RoleNotifier } from "./service.js";
import type { ResolvedContextPath } from "./path-resolution.js";
import type { RoleSubject, RoomRoleAssignment } from "./roles.js";
import type {
  PathRoom,
  AddNoteResult,
  GetRoomEventsInput,
  GetRoomEventsViewResult,
  GetRoomHealthInput,
  GetRoomHealthResult,
  GetRoomStateInput,
  GetRoomStateResult,
  HeartbeatReceiverResult,
  HeartbeatResult,
  JoinPathResult,
  KickMemberResult,
  KickMemberInput,
  LeaveRoomResult,
  ListNotesResult,
  ListRoomsInput,
  ListRoomsResult,
  Note,
  RoomActivity,
  AskRoomInput,
  AskRoomResult,
  ReplyToRequestResult,
  RequestRepliesInput,
  RequestRepliesResult,
  PassStickInput,
  PassStickResult,
  RelinquishOwnershipResult,
  MessageReceipt,
  RegisterNativeWakeEndpointResult,
  RegisterStandbyResult,
  RegisterReceiverResult,
  RegisterWakeEndpointResult,
  ReleaseStickInput,
  ReleaseStickResult,
  EventType,
  RoomEvent,
  SendMessageResult,
  MessageDelivery,
  TakeoverStickInput,
  TakeoverStickResult,
  WaitForEventsInput,
  WaitForEventsResult,
  WaitForTurnInput,
  WaitForTurnResult,
  UnregisterReceiverResult
} from "./types.js";
import { classifyAntigravitySurface, type DerivedIdentity } from "./identity.js";
import { createSystemProcessInspector } from "./process-utils.js";

export interface JoinPathCommandInput {
  context_path: string;
  room_id?: string;
  force_new?: boolean;
  recover?: boolean;
  /** Only set for an explicit join from an unmanaged session. */
  reopen_down?: boolean;
  reopen_archived?: boolean;
  resume_if_idle?: boolean;
  recovery_credentials?: Record<string, string>;
  invite_id?: string;
}

export interface LeaveRoomCommandInput {
  room_id: string;
}

export interface KickMemberCommandInput {
  room_id: string;
  target_agent_id: string;
  force?: boolean;
  reason?: string;
}

export interface HeartbeatCommandInput {
  room_id: string;
  lease_id: string;
  expected_turn_id: number;
}

export interface ReleaseStickCommandInput extends HeartbeatCommandInput {
  handoff: ReleaseStickInput["handoff"];
}

export interface PassStickCommandInput extends HeartbeatCommandInput {
  to_agent_id: string;
  handoff: PassStickInput["handoff"];
  operator_override?: boolean;
}

export interface WaitForTurnCommandInput {
  room_id: string;
  max_wait_ms?: number;
  auto_claim?: boolean;
  allow_solo_claim?: boolean;
  mode?: WaitForTurnInput["mode"];
  include_events?: boolean;
  after_event_seq?: number;
  target_agent_id?: WaitForTurnInput["target_agent_id"];
  advisory_takeover_wake?: boolean;
}

export interface RegisterReceiverCommandInput {
  room_id: string;
  receiver_id: string;
  harness_session_id?: string | null;
  host_id: string;
  pid: number;
  process_started_at: string;
  cursor_event_seq: number;
}

export interface HeartbeatReceiverCommandInput {
  room_id: string;
  receiver_id: string;
  cursor_event_seq: number;
}

export interface UnregisterReceiverCommandInput
  extends HeartbeatReceiverCommandInput {}

export interface RegisterWakeEndpointCommandInput {
  room_id: string;
  workspace_id: string;
  surface_id: string;
}

export interface RegisterStandbyCommandInput {
  room_id: string;
  transport: "cmux" | "manual";
  workspace_id?: string | null;
  surface_id?: string | null;
}

export interface TakeoverStickCommandInput {
  room_id: string;
  expected_turn_id: number;
  reason: string;
  operator_override?: boolean;
}

export interface AddNoteCommandInput {
  room_id: string;
  body: string;
  turn_id?: number;
}

export interface ListNotesCommandInput {
  room_id: string;
  after_note_id?: string;
  include_resolved?: boolean;
  include_all?: boolean;
  limit?: number;
}

export interface SendMessageCommandInput {
  room_id: string;
  body: string;
  to_agent_id?: string | null;
  to_agent_ids?: string[];
  delivery_hint?: "normal" | "interrupt";
  attachments?: MessageAttachment[];
  resolves?: string;
  client_request_id?: string;
}

export interface WaitForEventsCommandInput extends WaitForEventsInput {}

export class TalkingStickCommands {
  constructor(private readonly service = new TalkingStickService()) {}

  private detectKeeperEndpoint(identity: DerivedIdentity) {
    const endpoint = detectVisitorReturnAddress(process.env, identity);
    if (endpoint) return endpoint;
    const harness = identity.agent_id.split(":", 1)[0];
    if (harness === "agy" || harness === "antigravity" || process.env.ANTIGRAVITY_AGENT === "1" || process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.ANTIGRAVITY_TRAJECTORY_ID) {
      if (process.env.TT_SERVER_ENDPOINT?.trim() && process.env.TT_SERVER_TOKEN?.trim()) {
        throw new ProtocolError("invalid_input", "A server-managed Antigravity worker cannot register as an Antigravity Desktop keeper.");
      }
      if (!process.env.ANTIGRAVITY_CONVERSATION_ID?.trim()) {
        throw new ProtocolError("invalid_input", "Antigravity Desktop keeper registration requires ANTIGRAVITY_CONVERSATION_ID from a dedicated Antigravity Desktop chat.");
      }
      const surface = classifyAntigravitySurface(process.env);
      if (surface === "ide") {
        throw new ProtocolError("invalid_input", "Antigravity IDE sessions cannot register as an Antigravity Desktop keeper. Open a dedicated chat in Antigravity Desktop.");
      }
      if (surface === "cli") {
        throw new ProtocolError("invalid_input", "Antigravity CLI (agy) sessions cannot register as an Antigravity Desktop keeper. Open a dedicated chat in Antigravity Desktop.");
      }
      if (surface !== "desktop") {
        if (surface === "unknown" && !createSystemProcessInspector().inspect(process.ppid)) {
          throw new ProtocolError("invalid_input", "Antigravity's sandbox blocked process inspection (`ps`). Approve running this same command outside the sandbox.");
        }
        throw new ProtocolError("invalid_input", "Could not verify Antigravity Desktop process ancestry for this session. Run registration from a dedicated Antigravity Desktop chat.");
      }
    }
    throw new ProtocolError("invalid_input", "This session has no native inbox. Read room brief for updates.");
  }

  registerKeeper(identity: DerivedIdentity, alias: string, options?: { allow_reattach?: boolean }) {
    const endpoint = this.detectKeeperEndpoint(identity);
    return this.service.registerKeeper({
      alias,
      agent_id: identity.agent_id,
      endpoint,
      ...(options?.allow_reattach !== undefined ? { allow_reattach: options.allow_reattach } : {})
    });
  }

  createAntigravityKeeperChallenge(identity: DerivedIdentity, alias: string) {
    const endpoint = this.detectKeeperEndpoint(identity);
    return this.service.createAntigravityKeeperChallenge({
      alias,
      agent_id: identity.agent_id,
      endpoint
    });
  }

  verifyAntigravityKeeperChallenge(identity: DerivedIdentity, alias: string, code: string, options?: { allow_reattach?: boolean }) {
    const endpoint = this.detectKeeperEndpoint(identity);
    return this.service.verifyAntigravityKeeperChallenge({
      alias,
      agent_id: identity.agent_id,
      endpoint,
      code,
      ...(options?.allow_reattach !== undefined ? { allow_reattach: options.allow_reattach } : {})
    });
  }

  prepareKeeperDesignation(input: Parameters<TalkingStickService["prepareKeeperDesignation"]>[0]) {
    return this.service.prepareKeeperDesignation(input);
  }

  prepareKeeperTakeover(input: Parameters<TalkingStickService["prepareKeeperTakeover"]>[0]) {
    return this.service.prepareKeeperTakeover(input);
  }

  renameKeeper(identity: DerivedIdentity, input: { alias: string; new_alias: string; expected_inbox?: string }) {
    return this.service.renameKeeper({ ...input, agent_id: identity.agent_id });
  }

  unregisterKeeper(identity: DerivedIdentity, alias: string, expectedInbox?: string) {
    return this.service.unregisterKeeper({ alias, agent_id: identity.agent_id,
      ...(expectedInbox === undefined ? {} : { expected_inbox: expectedInbox }),
      harness_session_id: identity.process_metadata.harness_session_id,
      host_id: identity.process_metadata.harness_host_id ?? identity.process_metadata.host_id,
      process_metadata: identity.process_metadata });
  }

  unregisterStaleKeeper(identity: DerivedIdentity, input: { alias: string; incarnation: string }) {
    return this.service.unregisterStaleKeeper({ ...input, agent_id: identity.agent_id });
  }

  setRoomKeeper(identity: DerivedIdentity, input: Omit<Parameters<TalkingStickService["setRoomKeeper"]>[0], "agent_id">) {
    return this.service.setRoomKeeper({ ...input, agent_id: identity.agent_id });
  }

  getRoomKeeperMoveState(roomId: string) {
    return this.service.getRoomKeeperMoveState(roomId);
  }

  prepareSetKeeperDesignation(input: Parameters<TalkingStickService["prepareSetKeeperDesignation"]>[0]) {
    return this.service.prepareSetKeeperDesignation(input);
  }

  setSetKeeper(identity: DerivedIdentity, input: { set_name: string; alias: string }) {
    return this.service.setSetKeeper({ ...input, agent_id: identity.agent_id });
  }

  clearSetKeeper(identity: DerivedIdentity, input: { set_name: string }) {
    return this.service.clearSetKeeper({ ...input, agent_id: identity.agent_id });
  }

  getSetKeeper(name: string) {
    return this.service.getSetKeeper(name);
  }

  getRoomKeeper(roomId: string) {
    return this.service.getRoomKeeper(roomId);
  }

  keeperNotice(identity: DerivedIdentity, seq: number, markReviewed?: string) {
    return this.service.keeperNotice(identity, seq, markReviewed);
  }

  canopy(alias: string, identity?: DerivedIdentity) {
    return this.service.canopy(alias, identity);
  }

  keeperInboxCatchUp(identity: DerivedIdentity, limit?: number) {
    return this.service.keeperInboxCatchUp(identity, limit);
  }

  listKeepers(options?: { conversationTokens?: boolean }) {
    return this.service.listKeepers(options);
  }

  readMapWorld(visibleRoomIds?: ReadonlySet<string>, visibleKeeperAliases?: ReadonlySet<string>) {
    const rooms = visibleRoomIds ?? new Set(this.service.listRooms({ include_archived: true, read_only: true }).rooms.map((room) => room.room_id));
    const keepers = visibleKeeperAliases ?? new Set(this.service.listKeepers().map((keeper) => keeper.alias));
    return this.service.readMapWorld(rooms, keepers);
  }

  placeKeeperMapPatch(
    identity: DerivedIdentity,
    input: Omit<Parameters<TalkingStickService["placeKeeperMapPatch"]>[0], "agent_id">
  ) {
    return this.service.placeKeeperMapPatch({ ...input, agent_id: identity.agent_id });
  }

  getRoomReconfirmation(roomId: string) {
    return this.service.getRoomReconfirmation(roomId);
  }

  confirmGoals(identity: DerivedIdentity, input: { room_id: string; goal_ids: string[] }) {
    return this.service.confirmGoals({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  confirmBlockers(identity: DerivedIdentity, input: { room_id: string; blocker_ids: string[] }) {
    return this.service.confirmBlockers({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  recordRoomIdleWait(
    identity: DerivedIdentity,
    input: {
      room_id: string;
      reason: string;
      episode_key: string;
      goal_ids: ReadonlyArray<string>;
      blocker_ids: ReadonlyArray<string>;
    }
  ) {
    return this.service.recordRoomIdleWait({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  getRoomIdleWait(roomId: string) {
    return this.service.getRoomIdleWait(roomId);
  }

  listGoals(input: Parameters<TalkingStickService["listGoals"]>[0]) {
    return this.service.listGoals(input);
  }

  getGoalCounts() {
    return this.service.getGoalCounts();
  }

  getGoal(input: Parameters<TalkingStickService["getGoal"]>[0]) {
    return this.service.getGoal(input);
  }

  addGoal(identity: DerivedIdentity, input: Omit<Parameters<TalkingStickService["addGoal"]>[0], "agent_id">) {
    return this.service.addGoal({ ...input, agent_id: identity.agent_id });
  }

  dependency(identity: DerivedIdentity, input: Omit<Parameters<TalkingStickService["dependency"]>[0], "agent_id" | "process_metadata">) {
    return this.service.dependency({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  followGoal(identity: DerivedIdentity, input: Omit<Parameters<TalkingStickService["followGoal"]>[0], "agent_id">) {
    return this.service.followGoal({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  closeGoal(identity: DerivedIdentity, input: Omit<Parameters<TalkingStickService["closeGoal"]>[0], "agent_id">) {
    return this.service.closeGoal({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  updateGoal(identity: DerivedIdentity, input: Omit<Parameters<TalkingStickService["updateGoal"]>[0], "agent_id">) {
    return this.service.updateGoal({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  listSetGoals(input?: Parameters<TalkingStickService["listSetGoals"]>[0]) {
    return this.service.listSetGoals(input);
  }

  getSetGoal(input: Parameters<TalkingStickService["getSetGoal"]>[0]) {
    return this.service.getSetGoal(input);
  }

  addSetGoal(identity: DerivedIdentity, input: Omit<Parameters<TalkingStickService["addSetGoal"]>[0], "agent_id">) {
    return this.service.addSetGoal({ ...input, agent_id: identity.agent_id });
  }

  closeSetGoal(identity: DerivedIdentity, input: Omit<Parameters<TalkingStickService["closeSetGoal"]>[0], "agent_id">) {
    return this.service.closeSetGoal({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  listBlockers(input: {
    room_id: string;
    all?: boolean;
    viewer?: { agent_id?: string; process_metadata?: DerivedIdentity["process_metadata"]; is_operator?: boolean };
    now?: Date;
    check_interval_ms?: number;
  }) {
    return this.service.listBlockers({
      room_id: input.room_id,
      ...(input.all !== undefined ? { all: input.all } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.check_interval_ms !== undefined ? { check_interval_ms: input.check_interval_ms } : {}),
      ...(input.viewer ? {
        viewer: {
          agent_id: input.viewer.agent_id,
          process_metadata: input.viewer.process_metadata,
          is_operator: input.viewer.is_operator === true
        }
      } : {})
    });
  }

  listOverdueBlockers(
    identity: DerivedIdentity | undefined,
    input: Omit<NonNullable<Parameters<TalkingStickService["listOverdueBlockers"]>[0]>, "viewer"> & { is_operator?: boolean } = {}
  ) {
    const { is_operator, ...rest } = input;
    return this.service.listOverdueBlockers({
      ...rest,
      ...(identity ? {
        viewer: {
          agent_id: identity.agent_id,
          process_metadata: identity.process_metadata,
          is_operator: is_operator === true
        }
      } : {})
    });
  }

  recordKeeperBlockerWait(
    identity: DerivedIdentity,
    input: Omit<Parameters<TalkingStickService["recordKeeperBlockerWait"]>[0], "agent_id" | "process_metadata">
  ) {
    return this.service.recordKeeperBlockerWait({
      ...input,
      agent_id: identity.agent_id,
      process_metadata: identity.process_metadata
    });
  }

  getBlockerCounts() {
    return this.service.getBlockerCounts();
  }

  claimProfileNotices(): string[] {
    return this.service.claimProfileNotices();
  }

  addBlocker(identity: DerivedIdentity, input: { room_id: string; body: string; goal_id?: string }) {
    return this.service.addBlocker({ ...input, agent_id: identity.agent_id });
  }

  withdrawBlocker(identity: DerivedIdentity, input: { room_id: string; blocker_id: string; reason: string }) {
    return this.service.withdrawBlocker({ ...input, agent_id: identity.agent_id });
  }

  close(): void {
    this.service.close();
  }

  rekeyRoomPath(input: { room_id: string; canonical_path: string }): PathRoom {
    return this.service.rekeyRoomPath(input);
  }

  getDirectedMessages(input: { room_id: string; agent_id: string; after_event_seq: number; limit?: number }): RoomEvent[] {
    return this.service.getDirectedMessages(input);
  }

  getRoomRoles(input: { room_id: string }) {
    return this.service.getRoomRoles(input);
  }

  setRoomRoles(identity: DerivedIdentity, input: {
    room_id: string;
    changes: Array<{ subject: RoleSubject; roles: string[] | null }>;
    notify: (state: { version: number; assignments: RoomRoleAssignment[]; before: RoomRoleAssignment[] }) => { body: string; to_agent_ids: string[] };
  }) {
    return this.service.setRoomRoles({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  setRoomRolesBatch(identity: DerivedIdentity, input: {
    rooms: Array<{
      room_id: string;
      expected_version?: number;
      require_open?: boolean;
      expected_members?: Array<{ agent_id: string; joined_at: string }>;
      changes: Array<{ subject: RoleSubject; roles: string[] | null }>;
      notify: RoleNotifier;
    }>;
  }) {
    return this.service.setRoomRolesBatch({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  globalEventSeq(): number {
    return this.service.globalEventSeq();
  }

  armLaunchCatchup(input: { room_id: string; from_seq: number; harnesses: readonly string[] }): void {
    this.service.armLaunchCatchup(input);
  }

  summarizeRoomActivity(agentId: string, rooms: Array<{ room_id: string; after_event_seq: number }>) {
    return this.service.summarizeRoomActivity({ agent_id: agentId, rooms });
  }

  openRoom(input: { context_path: string }): PathRoom {
    return this.service.openRoom(input);
  }

  assertRoomAdmission(roomId: string): PathRoom {
    return this.service.assertRoomAdmission(roomId);
  }

  createRoomInvite(
    identity: DerivedIdentity,
    input: Omit<Parameters<TalkingStickService["createRoomInvite"]>[0], "invited_by">
  ) {
    return this.service.createRoomInvite({ ...input, invited_by: identity.agent_id });
  }

  publishRoomInviteEvent(roomId: string, inviteId: string): number {
    return this.service.publishRoomInviteEvent(roomId, inviteId);
  }

  deleteUnjoinedRoomInvite(roomId: string, inviteId: string): boolean {
    return this.service.deleteUnjoinedRoomInvite(roomId, inviteId);
  }

  listRoomInvites(input: Parameters<TalkingStickService["listRoomInvites"]>[0]) {
    return this.service.listRoomInvites(input);
  }

  getRoomMove(roomId: string) { return this.service.getRoomMove(roomId); }
  recordPaneHandoff(input: Parameters<TalkingStickService["recordPaneHandoff"]>[0]) { return this.service.recordPaneHandoff(input); }
  beginRoomMove(input: Parameters<TalkingStickService["beginRoomMove"]>[0]) { return this.service.beginRoomMove(input); }
  moveSnapshot(...args: Parameters<TalkingStickService["moveSnapshot"]>) { return this.service.moveSnapshot(...args); }
  openMoveDestination(...args: Parameters<TalkingStickService["openMoveDestination"]>) { return this.service.openMoveDestination(...args); }
  finishRoomMove(...args: Parameters<TalkingStickService["finishRoomMove"]>) { return this.service.finishRoomMove(...args); }

  listRoomSets() { return this.service.listRoomSets(); }
  getRoomSet(name: string) { return this.service.getRoomSet(name); }
  saveRoomSet(input: Parameters<TalkingStickService["saveRoomSet"]>[0]) { return this.service.saveRoomSet(input); }
  removeRoomSet(name: string) { return this.service.removeRoomSet(name); }
  checkRoomSetMoveCollision(sourcePath: string, destinationPath: string) {
    return this.service.checkRoomSetMoveCollision(sourcePath, destinationPath);
  }
  syncRoomSetMemberRoom(canonicalPath: string, roomId: string) {
    return this.service.syncRoomSetMemberRoom(canonicalPath, roomId);
  }

  roomDownPlan(roomId: string, actor: string) { return this.service.roomDownPlan(roomId, actor); }
  getRoomDown(roomId: string) { return this.service.getRoomDown(roomId); }
  startRoomDown(input: Parameters<TalkingStickService["startRoomDown"]>[0]) { return this.service.startRoomDown(input); }
  parkRoomDown(input: Parameters<TalkingStickService["parkRoomDown"]>[0]) { return this.service.parkRoomDown(input); }
  cancelRoomDown(...args: Parameters<TalkingStickService["cancelRoomDown"]>) { return this.service.cancelRoomDown(...args); }
  prepareRoomDownStops(...args: Parameters<TalkingStickService["prepareRoomDownStops"]>) { return this.service.prepareRoomDownStops(...args); }
  claimRoomDownStop(...args: Parameters<TalkingStickService["claimRoomDownStop"]>) { return this.service.claimRoomDownStop(...args); }
  recordRoomDownStop(...args: Parameters<TalkingStickService["recordRoomDownStop"]>) { return this.service.recordRoomDownStop(...args); }
  finishRoomDown(...args: Parameters<TalkingStickService["finishRoomDown"]>) { return this.service.finishRoomDown(...args); }
  setRoomArchived(identity: DerivedIdentity,
    input: Omit<Parameters<TalkingStickService["setRoomArchived"]>[0], "agent_id" | "process_metadata">) {
    return this.service.setRoomArchived({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  activateRoom(...args: Parameters<TalkingStickService["activateRoom"]>) { return this.service.activateRoom(...args); }

  checkRoomCloseOperator(roomId: string, identity: DerivedIdentity) {
    return this.service.checkRoomCloseOperator(roomId, identity.agent_id, identity.process_metadata);
  }

  roomCloseRefusal(roomId: string, archive: boolean) { return this.service.roomCloseRefusal(roomId, archive); }
  roomCloseMembers(roomId: string, workerIds?: ReadonlySet<string>) { return this.service.roomCloseMembers(roomId, workerIds); }
  roomCloseRunning(roomId: string) { return this.service.roomCloseRunning(roomId); }
  roomCloseRunningMembers(roomId: string) { return this.service.roomCloseRunningMembers(roomId); }
  inspectForeignHostedCandidates(roomId: string) { return this.service.inspectForeignHostedCandidates(roomId); }
  detachForeignHostedMember(input: Parameters<TalkingStickService["detachForeignHostedMember"]>[0]) {
    return this.service.detachForeignHostedMember(input);
  }
  roomCloseAudience(roomId: string) { return this.service.roomCloseAudience(roomId); }
  roomCloseOpen(roomId: string) { return this.service.roomCloseOpen(roomId); }
  closeRoom(input: Parameters<TalkingStickService["closeRoom"]>[0]) { return this.service.closeRoom(input); }
  removeStoppedWorkerMember(input: Parameters<TalkingStickService["removeStoppedWorkerMember"]>[0]): void {
    this.service.removeStoppedWorkerMember(input);
  }
  closeRoomStops(input: Parameters<TalkingStickService["closeRoomStops"]>[0]) { return this.service.closeRoomStops(input); }

  retireUnoccupiedRoom(input: Parameters<TalkingStickService["retireUnoccupiedRoom"]>[0]): { retired: boolean } {
    return this.service.retireUnoccupiedRoom(input);
  }

  listRooms(input: ListRoomsInput = {}): ListRoomsResult {
    return this.service.listRooms(input);
  }

  peekRoomForPath(input: { context_path: string }): { room_path: string; room: PathRoom | null } {
    return this.service.peekRoomForPath(input);
  }

  peekResolvedRoom(resolved: ResolvedContextPath): { room_path: string; room: PathRoom | null } {
    return this.service.peekResolvedRoom(resolved);
  }

  heldDeliveries() {
    return this.service.heldDeliveries();
  }

  findMembersForSession(input: { harness_name: string; harness_session_id: string }) {
    return this.service.findMembersForSession(input);
  }

  findAllSessionMembers() {
    return this.service.findAllSessionMembers();
  }

  getHostEventCursor(): number {
    return this.service.getHostEventCursor();
  }

  getRoomActivity(input: { room_id: string }): RoomActivity {
    return this.service.getRoomActivity(input);
  }

  getOpenNotes(input: { room_id: string; limit: number }): { notes: Note[]; total: number } {
    return this.service.getOpenNotes(input);
  }

  roomHandoffPointer(roomId: string) {
    return this.service.roomHandoffPointer(roomId);
  }

  showRoomHandoff(roomId: string, snapshotId?: string) {
    return this.service.showRoomHandoff(roomId, snapshotId);
  }

  readRoomHandoff(identity: DerivedIdentity, roomId: string, snapshotId?: string) {
    return this.service.readRoomHandoff(roomId, identity.agent_id, snapshotId);
  }

  clearRoomHandoff(identity: DerivedIdentity, roomId: string) {
    return this.service.clearRoomHandoff(roomId, identity.agent_id);
  }

  startRoomHandoff(identity: DerivedIdentity, roomId: string) {
    return this.service.startRoomHandoff(roomId, identity.agent_id);
  }

  addRoomHandoffStory(identity: DerivedIdentity, roomId: string, body: string, snapshotId?: string) {
    return this.service.addRoomHandoffStory(roomId, identity.agent_id, body, snapshotId);
  }

  importRoomHandoff(identity: DerivedIdentity, roomId: string, logbook: RoomHandoffLogbook) {
    return this.service.importRoomHandoff(roomId, identity.agent_id, logbook);
  }

  joinPath(
    identity: DerivedIdentity,
    input: JoinPathCommandInput
  ): JoinPathResult {
    return this.service.joinPath({
      agent_id: identity.agent_id,
      context_path: input.context_path,
      room_id: input.room_id,
      force_new: input.force_new,
      process_metadata: identity.process_metadata,
      ...(input.recover ? { recover: true, recovery_credentials: input.recovery_credentials } : {}),
      ...(input.invite_id ? { invite_id: input.invite_id } : {}),
      ...(input.reopen_down ? { reopen_down: true } : {}),
      ...(input.reopen_archived ? { reopen_archived: true } : {}),
      ...(input.resume_if_idle ? { resume_if_idle: true } : {})
    });
  }

  leaveRoom(
    identity: DerivedIdentity,
    input: LeaveRoomCommandInput
  ): LeaveRoomResult {
    return this.service.leaveRoom({
      agent_id: identity.agent_id,
      room_id: input.room_id
    });
  }

  kickMember(
    identity: DerivedIdentity,
    input: KickMemberCommandInput & Pick<KickMemberInput, "stop_target" | "preserve_room" | "unmanaged_joined_at">
  ): KickMemberResult {
    return this.service.kickMember({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      target_agent_id: input.target_agent_id,
      force: input.force,
      reason: input.reason,
      stop_target: input.stop_target,
      preserve_room: input.preserve_room,
      unmanaged_joined_at: input.unmanaged_joined_at
    });
  }

  kickTarget(roomId: string, agentId: string) { return this.service.kickTarget(roomId, agentId); }

  kickProcessPeers(host: string, pid: number, startedAt: string, roomId: string, agentId: string): string[] {
    return this.service.kickProcessPeers(host, pid, startedAt, roomId, agentId);
  }

  withKickProcessPeers<T>(host: string, pid: number, startedAt: string, roomId: string, agentId: string,
    action: (peers: string[]) => T): T {
    return this.service.withKickProcessPeers(host, pid, startedAt, roomId, agentId, action);
  }

  recordKickStop(identity: DerivedIdentity, roomId: string, target: string, description: string): void {
    this.service.recordKickStop(roomId, identity.agent_id, target, description);
  }

  waitForTurn(
    identity: DerivedIdentity,
    input: WaitForTurnCommandInput
  ): Promise<WaitForTurnResult> {
    return this.service.waitForTurn({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      max_wait_ms: input.max_wait_ms,
      auto_claim: input.auto_claim,
      allow_solo_claim: input.allow_solo_claim,
      mode: input.mode,
      include_events: input.include_events,
      after_event_seq: input.after_event_seq,
      target_agent_id: input.target_agent_id,
      advisory_takeover_wake: input.advisory_takeover_wake,
      process_metadata: identity.process_metadata
    });
  }

  registerReceiver(
    identity: DerivedIdentity,
    input: RegisterReceiverCommandInput
  ): RegisterReceiverResult {
    return this.service.registerReceiver({
      agent_id: identity.agent_id,
      ...input
    });
  }

  heartbeatReceiver(
    identity: DerivedIdentity,
    input: HeartbeatReceiverCommandInput
  ): HeartbeatReceiverResult {
    return this.service.heartbeatReceiver({
      agent_id: identity.agent_id,
      ...input
    });
  }

  unregisterReceiver(
    identity: DerivedIdentity,
    input: UnregisterReceiverCommandInput
  ): UnregisterReceiverResult {
    return this.service.unregisterReceiver({
      agent_id: identity.agent_id,
      ...input
    });
  }

  registerManagedGuard(identity: DerivedIdentity, input: { room_id: string; lease_id: string }): void {
    const endpoint = process.env.TT_SERVER_ENDPOINT;
    const secret = process.env.TT_SERVER_TOKEN;
    const { pid, process_started_at, host_id } = identity.process_metadata;
    if (!endpoint || !secret || !host_id || !pid || pid <= 1 || !process_started_at?.trim()) return;
    recordManagedGuard(this.service.db, { ...input, agent_id: identity.agent_id, host_id,
      address: endpoint, secret, pid, process_started_at: process_started_at.trim() });
  }

  registerWakeEndpoint(
    identity: DerivedIdentity,
    input: RegisterWakeEndpointCommandInput
  ): RegisterWakeEndpointResult {
    return this.service.registerWakeEndpoint({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      workspace_id: input.workspace_id,
      surface_id: input.surface_id,
      harness_session_id:
        identity.process_metadata.harness_session_id ?? ""
    });
  }

  registerNativeWakeEndpoints(
    identity: DerivedIdentity,
    input: { room_id: string; env?: NodeJS.ProcessEnv; host_id?: string }
  ): RegisterNativeWakeEndpointResult[] {
    const harnessSessionId = identity.process_metadata.harness_session_id;
    if (!harnessSessionId) {
      return [];
    }
    return detectNativeWakeEndpoints(input.env ?? process.env, {
      agent_id: identity.agent_id,
      harness_session_id: harnessSessionId
    }).map((endpoint) =>
      this.service.registerNativeWakeEndpoint({
        agent_id: identity.agent_id,
        room_id: input.room_id,
        transport: endpoint.transport,
        address: endpoint.address,
        secret: endpoint.secret,
        harness_session_id: harnessSessionId,
        host_id: input.host_id ?? os.hostname()
      })
    );
  }

  registerStandby(
    identity: DerivedIdentity,
    input: RegisterStandbyCommandInput
  ): RegisterStandbyResult {
    return this.service.registerStandby({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      transport: input.transport,
      workspace_id: input.workspace_id,
      surface_id: input.surface_id,
      process_metadata: identity.process_metadata
    });
  }

  heartbeat(
    identity: DerivedIdentity,
    input: HeartbeatCommandInput
  ): HeartbeatResult {
    return this.service.heartbeat({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      lease_id: input.lease_id,
      expected_turn_id: input.expected_turn_id
    });
  }

  relinquishOwnership(
    identity: DerivedIdentity,
    input: HeartbeatCommandInput
  ): RelinquishOwnershipResult {
    return this.service.relinquishOwnership({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      lease_id: input.lease_id,
      expected_turn_id: input.expected_turn_id
    });
  }

  releaseStick(
    identity: DerivedIdentity,
    input: ReleaseStickCommandInput
  ): ReleaseStickResult {
    return this.service.releaseStick({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      lease_id: input.lease_id,
      expected_turn_id: input.expected_turn_id,
      handoff: input.handoff,
      process_metadata: identity.process_metadata
    });
  }

  passStick(
    identity: DerivedIdentity,
    input: PassStickCommandInput
  ): PassStickResult {
    return this.service.passStick({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      lease_id: input.lease_id,
      expected_turn_id: input.expected_turn_id,
      to_agent_id: input.to_agent_id,
      handoff: input.handoff,
      operator_override: input.operator_override,
      process_metadata: identity.process_metadata
    });
  }

  takeoverStick(
    identity: DerivedIdentity,
    input: TakeoverStickCommandInput
  ): TakeoverStickResult {
    return this.service.takeoverStick({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      expected_turn_id: input.expected_turn_id,
      reason: input.reason,
      operator_override: input.operator_override,
      process_metadata: identity.process_metadata
    });
  }

  getRoomState(input: GetRoomStateInput): GetRoomStateResult {
    return this.service.getRoomState(input);
  }

  async clearAcknowledgedKeeperBatch(identity: DerivedIdentity, token: string) {
    try {
      const receipt = this.service.keeperQueueReceipt(identity, token);
      if (receipt) await pruneKeeperBatch(receipt.thread, receipt.reviewed);
    } catch { /* Native cleanup cannot roll back the durable acknowledgement. */ }
  }

  acknowledgeNativeDelivery(identity: DerivedIdentity, token: string) {
    return this.service.acknowledgeNativeDelivery({ agent_id: identity.agent_id, token,
      harness_session_id: identity.process_metadata.harness_session_id,
      host_id: identity.process_metadata.harness_host_id ?? identity.process_metadata.host_id,
      process_metadata: identity.process_metadata });
  }

  getRoomEvents(input: GetRoomEventsInput): RoomEvent[] {
    return this.service.getRoomEvents(input);
  }

  getRecentRoomEvents(input: {
    room_id: string;
    limit: number;
    event_types?: EventType[];
    before_event_seq?: number;
    after_event_seq?: number;
  }): RoomEvent[] {
    return this.service.getRecentRoomEvents(input);
  }

  pendingWorkerMessages(room: string, agent: string, after: number) {
    return this.service.pendingWorkerMessages(room, agent, after);
  }

  getRoomEventsView(input: GetRoomEventsInput): GetRoomEventsViewResult {
    return this.service.getRoomEventsView(input);
  }

  getRoomHealth(
    identity: DerivedIdentity | null,
    input: GetRoomHealthInput
  ): GetRoomHealthResult {
    return this.service.getRoomHealth({
      ...input,
      agent_id: identity?.agent_id ?? input.agent_id,
      process_metadata: identity?.process_metadata ?? input.process_metadata
    });
  }

  getHumanChatTheme(humanId: string): string | undefined {
    return this.service.getHumanChatTheme(humanId);
  }

  setHumanChatTheme(identity: DerivedIdentity, input: { room_id: string; theme: string }): void {
    this.service.setHumanChatTheme({ ...input, agent_id: identity.agent_id });
  }

  getHumanAttention(input: { room_id: string; human_id: string }): { messages: RoomEvent[]; total: number; acknowledged: number[] } {
    return this.service.getHumanAttention(input);
  }

  countHumanAttention(input: { room_id: string; human_id: string }): number {
    return this.service.countHumanAttention(input);
  }

  getHumanChatClearCursor(input: { room_id: string; human_id: string }): number {
    return this.service.getHumanChatClearCursor(input);
  }

  clearHumanChat(identity: DerivedIdentity, input: { room_id: string }): { event_seq: number } {
    return this.service.clearHumanChat({ ...input, agent_id: identity.agent_id });
  }

  acknowledgeHumanMessage(identity: DerivedIdentity, input: { room_id: string; event_seq: number }): void {
    this.service.acknowledgeHumanMessage({ ...input, agent_id: identity.agent_id });
  }

  getMessageReceipts(input: { room_id: string; event_seqs: number[] }): MessageReceipt[] {
    return this.service.getMessageReceipts(input);
  }

  flushWakes(roomId?: string, agentId?: string): Promise<void> {
    return this.service.flushWakes(roomId, agentId);
  }

  sendMessageAndWake(
    identity: DerivedIdentity,
    input: SendMessageCommandInput,
    onDelivery?: (delivery: MessageDelivery, sent: SendMessageResult) => void
  ): Promise<SendMessageResult> {
    return this.service.sendMessageAndWake({ ...input, agent_id: identity.agent_id,
      process_metadata: identity.process_metadata }, onDelivery);
  }

  // Visitors are identified but never registered: asking never creates a
  // membership or refreshes presence, and only captures a direct native return
  // address (claude_inbox or codex_queue) from the asker's own environment.
  setLiaison(identity: DerivedIdentity, input: { room_id: string; liaison_agent_id: string | null }) {
    return this.service.setLiaison({ ...input, agent_id: identity.agent_id });
  }

  askRoom(identity: DerivedIdentity, input: Omit<AskRoomInput, "agent_id">): Promise<AskRoomResult> {
    const returnAddress = input.return_address ?? detectVisitorReturnAddress(process.env, identity);
    return this.service.askRoom({
      ...input,
      agent_id: identity.agent_id,
      process_metadata: identity.process_metadata,
      ...(returnAddress ? { return_address: returnAddress } : {})
    });
  }

  messageKeeper(identity: DerivedIdentity, input: { alias: string; body: string; expected_inbox?: string }) {
    if (!identity.agent_id.startsWith("human:")) {
      throw new ProtocolError("operator_only", "Only the operator may start a private keeper conversation.");
    }
    return this.service.messageKeeper({ ...input, agent_id: identity.agent_id });
  }

  listKeeperConversation(identity: DerivedIdentity, alias: string) {
    if (!identity.agent_id.startsWith("human:")) {
      throw new ProtocolError("operator_only", "Only the operator may read a private keeper conversation.");
    }
    return this.service.readKeeperConversation(alias, 20).messages;
  }

  replyToKeeperConversation(identity: DerivedIdentity, input: { request_id: string; body: string }) {
    return this.service.replyToKeeperConversation({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  readMessageBody(
    identity: DerivedIdentity,
    input: { room_id: string; event_seq: number; offset?: number; limit?: number }
  ) {
    return this.service.readMessageBody({
      ...input,
      agent_id: identity.agent_id,
      process_metadata: identity.process_metadata
    });
  }

  readKeeperConversationMessage(
    identity: DerivedIdentity,
    input: { seq: number; offset?: number; limit?: number }
  ) {
    return this.service.readKeeperConversationMessage({
      ...input,
      agent_id: identity.agent_id,
      process_metadata: identity.process_metadata
    });
  }

  replyToRequest(identity: DerivedIdentity, input: { request_id: string; body: string }): ReplyToRequestResult {
    return this.service.replyToRequest({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  replyToRequestAndWake(identity: DerivedIdentity, input: { request_id: string; body: string }): Promise<ReplyToRequestResult> {
    return this.service.replyToRequestAndWake({ ...input, agent_id: identity.agent_id, process_metadata: identity.process_metadata });
  }

  handOffRequest(identity: DerivedIdentity, input: { request_id: string; to: string }) {
    return this.service.handOffRequest({ ...input, agent_id: identity.agent_id });
  }

  getRequestReplies(input: RequestRepliesInput): RequestRepliesResult {
    return this.service.getRequestReplies(input);
  }

  sendMessage(
    identity: DerivedIdentity,
    input: SendMessageCommandInput
  ): SendMessageResult {
    return this.service.sendMessage({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      body: input.body,
      to_agent_id: input.to_agent_id,
      delivery_hint: input.delivery_hint,
      attachments: input.attachments,
      resolves: input.resolves,
      process_metadata: identity.process_metadata
    });
  }

  waitForEvents(input: WaitForEventsCommandInput): Promise<WaitForEventsResult> {
    return this.service.waitForEvents(input);
  }

  getLatestEventSeq(input: { room_id: string }): number {
    return this.service.getLatestEventSeq(input);
  }

  addNote(
    identity: DerivedIdentity,
    input: AddNoteCommandInput
  ): AddNoteResult {
    return this.service.addNote({
      agent_id: identity.agent_id,
      room_id: input.room_id,
      body: input.body,
      turn_id: input.turn_id,
      process_metadata: identity.process_metadata
    });
  }

  listNotes(
    identity: DerivedIdentity | null,
    input: ListNotesCommandInput
  ): ListNotesResult {
    return this.service.listNotes({
      room_id: input.room_id,
      agent_id: identity?.agent_id,
      after_note_id: input.after_note_id,
      include_resolved: input.include_resolved,
      include_all: input.include_all,
      limit: input.limit,
      process_metadata: identity?.process_metadata
    });
  }
}
