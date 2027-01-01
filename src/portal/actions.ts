import { PortalShutdown } from "./room-shutdown.js";
import { confirmPortalHeadlessAccess } from "../headless-access.js";
import { stopAndRemovePortalWorker, workerStartFingerprint, type WorkerRemoval } from "./worker-removal.js";
import type { DerivedIdentity } from "../identity.js";
import { changeRoomArchive, reopenDownRoom } from "../room-archive.js";
import { closePortalRoom, detachPortalForeignMember, retirePortalRoom } from "./room-management.js";
import { applyPortalRoomRoles, type PortalRoomRolesBatchItem } from "./room-roles.js";
import {
  applyPortalModelBatch,
  applyPortalModels,
  portalModelResults,
  portalSettingsBatchStatus,
  previewPortalModelBatch,
  previewPortalModels,
  refreshPortalModelCatalog,
  type PortalModelEdit,
  type PortalSettingsBatchInput
} from "./model-plans.js";
import { MAX_BATCH_ITEMS, type BatchPreviewInput } from "../server/settings-batch.js";
import type { ModelScope } from "../server/model-plan.js";
import type { Harness } from "../server/adapter.js";
import type { RoleSubject } from "../roles.js";
import { steerHeldDeliveryFromPortal } from "./held-delivery.js";
import { startPortalRoom } from "./room-start.js";
import { inviteHeadlessFromPortal } from "../cli/room-invite.js";
import { LAUNCH_AGENTS, type LaunchAgent } from "../workspace-launch.js";
import { bringWorkerRoomUp, DOWN_ROOM_WORKER_REASON } from "../server/down-room-recovery.js";
import { folderMissing } from "../server/snapshot.js";
import type { WorkerSpec } from "../server/adapter.js";
import { createHash } from "node:crypto";
import type { BuildInfo } from "../build-info.js";
import type { PortalUpdater } from "./update.js";
import { TalkingStickCommands } from "../commands.js";
import { isProtocolError, isSqliteBusy, ProtocolError } from "../errors.js";
import { createChatIdentity, deriveHumanCliIdentity } from "../identity.js";
import { createSystemNativeWakeTransport } from "../native-wake.js";
import { inspectServerState, prepareServerRoot, workerStateDirectory } from "../server/root.js";
import { ServerStore, serverDatabasePath } from "../server/state.js";
import { ARCHIVED_ROOM_WORKER_REASON, removeStoppedWorker, requestWorkerControl, type WorkerControlAction } from "../server/worker-control.js";
import { readServerOwnerLock } from "../server/daemon.js";
import { systemProcessLiveness } from "../server/run.js";
import { modelUpgradeMessage, requestWorkerModelChange, requiredModelCapability, type WorkerModelActionMode } from "../server/worker-model.js";
import { TalkingStickService } from "../service.js";
import type { RoomKeeperMoveFence } from "../types.js";
import { createSystemWakeTransport } from "../wake.js";
import { openKeeperSession, planKeeperOpen } from "../keeper-open.js";
import { renameKeeper, tellRenamedKeeper } from "../keeper-rename.js";
import { listServerKeepers, normalizeKeeperStartModel, restartServerKeeper, setServerKeeperRemoteControl, startServerKeeper, stopServerKeeper } from "../keeper-server.js";

const actionInfo = {
  "blocker.answer": false,
  "blocker.confirm": false,
  "room.message": false,
  "room.up": true,
  "room.down.preview": false,
  "room.down": true,
  "room.down.cancel": true,
  "room.reopen": true,
  "room.delete": true,
  "room.close": true,
  "room.archive": false,
  "room.restore": false,
  "room.invite": false,
  "room.start": false,
  "room.set_roles": false,
  "models.preview": false,
  "models.apply": false,
  "models.result": false,
  "models.refresh": false,
  "models.batch_preview": false,
  "models.batch_apply": false,
  "models.batch_status": false,
  "keeper.message": false,
  "keeper.assign": false,
  "keeper.open": false,
  "keeper.start": false,
  "keeper.restart": true,
  "keeper.stop": true,
  "keeper.remote_control": true,
  "keeper.remove": true,
  "keeper.rename": false,
  "keeper.unassign": false,
  "map.place_patch": false,
  "member.remove": true,
  "member.detach": true,
  "goal.confirm": false,
  "goal.close": false,
  "worker.resume": false,
  "worker.restart": true,
  "worker.set_model": false,
  "worker.ack_reminder": true,
  "worker.pause": true,
  "worker.stop": true,
  "worker.remove": true,
  "worker.stop_remove": true,
  "portal.restart": true,
  "portal.update.check": false,
  "portal.update.build": false,
  "portal.update.install": true,
  "portal.update.discard": false
} as const;
type ActionName = keyof typeof actionInfo;

export const PORTAL_ACTIONS = Object.entries(actionInfo).map(([name, confirm]) => ({ name, confirm }));

export type PortalActionReply = { status: number; body:
  { ok: true; result: unknown } | { ok: false; code: string; message: string } };

/**
 * The portal process as its own actions see it: the build it loaded, the
 * build on disk now, and how to start again on that one. `restart` is absent
 * when nothing can start the portal again (it was not launched by `rooms portal`).
 */
export interface PortalRuntime {
  build: BuildInfo;
  diskBuild: () => BuildInfo;
  restart?: (build: string) => void | Promise<void>;
  /** Updates the checkout this portal runs from. Absent where the installation is not one. */
  update?: PortalUpdater;
}

export function actionFailure(status: number, code: string, message: string): PortalActionReply {
  return { status, body: { ok: false, code, message } };
}

type Args = Record<string, unknown>;
type Request = { requestId: string; confirmed: boolean; input: ActionInput };
type ActionInput =
  | { name: "blocker.confirm"; args: { room_id: string; blocker_id: string } }
  | { name: "blocker.answer"; args: { room_id: string; blocker_id: string; body: string } }
  | { name: "room.message"; args: { room_id: string; body: string; to_agent_id?: string; to_agent_ids?: string[]; delivery_hint?: "normal" | "interrupt" } }
  | { name: "room.invite"; args: { room_id: string; harness: LaunchAgent; restricted: boolean } }
  | {
      name: "room.start";
      args: {
        path: string;
        agents?: LaunchAgent[];
        restricted: boolean;
        create_folder: boolean;
        keeper?: string | null;
        keeper_inbox?: string;
      };
    }
  | { name: "room.archive" | "room.restore"; args: { room_id: string } }
  | { name: "room.down.preview"; args: { room_id: string } }
  | { name: "room.down"; args: { room_id: string; confirmation: string } }
  | { name: "room.down.cancel"; args: { room_id: string; attempt: string } }
  | { name: "room.reopen"; args: { room_id: string; attempt: string } }
  | { name: "room.delete"; args: { room_id: string; name: string } }
  | { name: "room.close"; args: { room_id: string; name: string; then: "archive" | "delete"; members: string } }
  | { name: "room.up"; args: { room_id: string; worker_id: string } }
  | { name: "room.set_roles"; args: { rooms: PortalRoomRolesBatchItem[] } }
  | { name: "models.preview"; args: { scope: ModelScope; edit?: PortalModelEdit } }
  | { name: "models.apply"; args: { scope: ModelScope; edit: PortalModelEdit; confirmation: string } }
  | { name: "models.result"; args: { confirmation: string } }
  | { name: "models.refresh"; args: { worker_id: string; fence: string } }
  | { name: "models.batch_preview"; args: { items: BatchPreviewInput[] } }
  | { name: "models.batch_apply"; args: PortalSettingsBatchInput }
  | { name: "models.batch_status"; args: { operation_id: string } }
  | { name: "keeper.message"; args: { alias: string; body: string; inbox?: string } }
  | { name: "keeper.assign"; args: { room_id: string; alias: string | null; if_unassigned?: true; inbox?: string; move_fence?: RoomKeeperMoveFence } }
  | { name: "keeper.open"; args: { alias: string; harness: string } }
  | { name: "keeper.start"; args: { alias: string; harness: "claude" | "codex"; full: boolean; model?: string } }
  | { name: "keeper.restart" | "keeper.stop"; args: { alias: string } }
  | {
      name: "keeper.remote_control";
      args: {
        alias: string;
        enabled: boolean;
        worker_id: string;
        generation: number;
        session_id: string;
        expected_version: number;
        inbox?: string;
      };
    }
  | { name: "keeper.remove"; args: { alias: string; inbox?: string } }
  | { name: "keeper.rename"; args: { alias: string; new_alias: string; inbox?: string } }
  | { name: "keeper.unassign"; args: { room_id: string; alias: string; move_fence?: RoomKeeperMoveFence } }
  | {
      name: "map.place_patch";
      args: {
        world_id: string;
        layout_version: number;
        topology_revision: number;
        conversation_inbox: string;
        expected_version: number;
        x: number;
        y: number;
      };
    }
  | { name: "member.remove"; args: { room_id: string; agent_id: string; joined_at: string } }
  | { name: "member.detach"; args: { room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string } }
  | { name: "goal.confirm"; args: { room_id: string; goal_id: string } }
  | { name: "goal.close"; args: { room_id: string; goal_id: string; status: "done" | "failed" | "withdrawn"; evidence: string } }
  | { name: "portal.restart"; args: { build: string } }
  | { name: "portal.update.check"; args: Record<string, never> }
  | { name: "portal.update.build" | "portal.update.discard"; args: { to: string } }
  | { name: "portal.update.install"; args: { from: string; to: string; confirm: string } }
  | { name: "worker.ack_reminder"; args: { room_id: string; worker_id: string; token: string } }
  | { name: "worker.set_model"; args: { worker_id: string; model: string | null; mode: WorkerModelActionMode; fence: string; room_id?: string } }
  | { name: "worker.stop_remove"; args: WorkerRemoval }
  | { name: "worker.remove"; args: { worker_id: string; room_id: string } }
  | { name: `worker.${WorkerControlAction}`; args: { worker_id: string; room_id?: string; desired_version?: number; fresh?: true; record?: string } };

function parseMoveFence(raw: unknown): RoomKeeperMoveFence {
  const obj = object(raw, ["v", "current_inbox", "revision", "pending_digest"]);
  if (obj.v !== 1) throw new ProtocolError("invalid_input", "move_fence.v must be 1.");
  if (
    obj.current_inbox !== null &&
    (typeof obj.current_inbox !== "string" || !obj.current_inbox.trim() || obj.current_inbox.length > 128 || obj.current_inbox.includes("\0"))
  ) {
    throw new ProtocolError("invalid_input", "move_fence.current_inbox must be null or a non-empty string.");
  }
  if (
    obj.revision !== null &&
    (typeof obj.revision !== "number" || !Number.isSafeInteger(obj.revision) || obj.revision < 0)
  ) {
    throw new ProtocolError("invalid_input", "move_fence.revision must be null or a non-negative integer.");
  }
  return {
    v: 1,
    current_inbox: obj.current_inbox,
    revision: obj.revision,
    pending_digest: string(obj, "pending_digest", 128)
  };
}

function object(value: unknown, allowed: string[]): Args {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    throw new ProtocolError("invalid_input", "Unexpected or missing action object fields.");
  }
  return value as Args;
}

function string(args: Args, key: string, max = 256): string {
  const value = args[key];
  if (typeof value !== "string" || !value.length || value.length > max || value.includes("\0")) {
    throw new ProtocolError("invalid_input", `${key} must be a non-empty string of at most ${max} characters.`);
  }
  return value;
}

/** A message's own text: any size and any characters, kept exactly as sent. */
function messageBody(args: Args): string {
  if (typeof args.body !== "string" || !args.body.length) {
    throw new ProtocolError("invalid_input", "body must be a non-empty string.");
  }
  return args.body;
}

/** A full commit id and nothing else: the only shape an update action accepts for a commit. */
function commit(args: Args, key: string): string {
  const value = string(args, key, 64);
  if (!/^[0-9a-f]{40,64}$/.test(value)) throw new ProtocolError("invalid_input", `${key} must be a full commit id.`);
  return value;
}

function roomIdList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64) {
    throw new ProtocolError("invalid_input", "contributing_rooms must be an array of at most 64 room ids.");
  }
  return value.map((room) => {
    if (typeof room !== "string" || !room || room.length > 128 || room.includes("\0")) {
      throw new ProtocolError("invalid_input", "Invalid contributing room id.");
    }
    return room;
  });
}

function parseRoleRooms(rawRooms: unknown[]): PortalRoomRolesBatchItem[] {
  return rawRooms.map((entry) => {
    const roomObj = object(entry, ["room_id", "expected_version", "changes"]);
    const room_id = string(roomObj, "room_id", 128);
    if (typeof roomObj.expected_version !== "number" || !Number.isSafeInteger(roomObj.expected_version) || roomObj.expected_version < 0) {
      throw new ProtocolError("invalid_input", "expected_version must be a non-negative integer.");
    }
    if (!Array.isArray(roomObj.changes) || roomObj.changes.length === 0 || roomObj.changes.length > 64) {
      throw new ProtocolError("invalid_input", "changes must be a non-empty array of at most 64 role edits.");
    }
    const changes = roomObj.changes.map((rawChange) => {
      const ch = object(rawChange, ["subject", "roles", "expected_joined_at"]);
      const subject = string(ch, "subject", 256);
      if (!/^(agent|harness):\S+$/.test(subject)) {
        throw new ProtocolError("invalid_input", `Invalid role subject ${subject}.`);
      }
      let roles: string[] | null;
      if (ch.roles === null) {
        roles = null;
      } else if (Array.isArray(ch.roles) && ch.roles.length <= 24) {
        roles = ch.roles.map((r) => {
          if (typeof r !== "string" || !r.length || r.length > 64 || r.includes("\0")) {
            throw new ProtocolError("invalid_input", "Each role name must be a non-empty string.");
          }
          return r;
        });
      } else {
        throw new ProtocolError("invalid_input", "roles must be null or an array of up to 24 strings.");
      }
      const expected_joined_at = ch.expected_joined_at === undefined ? undefined : string(ch, "expected_joined_at", 64);
      if (subject.startsWith("agent:") && !expected_joined_at) {
        throw new ProtocolError("invalid_input", `expected_joined_at is required for ${subject}.`);
      }
      return { subject: subject as RoleSubject, roles, ...(expected_joined_at ? { expected_joined_at } : {}) };
    });
    return { room_id, expected_version: roomObj.expected_version, changes };
  });
}

function parseModelEditArg(rawEdit: unknown, keys = ["model", "effort", "except", "retry", "expected"]): PortalModelEdit {
  const e = object(rawEdit, keys);
  const out: PortalModelEdit = {};
  for (const key of ["model", "effort"] as const) {
    if (e[key] === null) out[key] = null;
    else if (e[key] !== undefined) {
      const val = string(e, key, 256);
      if (val.trim() !== val || /[\x00-\x1f\x7f]/.test(val)) {
        throw new ProtocolError("invalid_input", `Invalid ${key}.`);
      }
      out[key] = val;
    }
  }
  if (e.except !== undefined) {
    if (!Array.isArray(e.except) || e.except.length > 128) {
      throw new ProtocolError("invalid_input", "except must be an array of at most 128 worker ids.");
    }
    out.except = e.except.map((id) => {
      if (typeof id !== "string" || !id || id.length > 64 || !/^[a-z0-9][a-z0-9._-]*$/.test(id)) {
        throw new ProtocolError("invalid_input", "Invalid except worker id.");
      }
      return id;
    });
  }
  if (e.retry !== undefined) {
    const retry = string(e, "retry", 128);
    if (!/^[0-9a-f]{16,128}$/.test(retry)) throw new ProtocolError("invalid_input", "Invalid retry id.");
    out.retry = retry;
  }
  if (e.expected !== undefined) {
    const exp = object(e.expected, ["worker_id", "fence", "room_id", "keeper_inbox", "contributing_rooms"]);
    const worker_id = string(exp, "worker_id", 64);
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(worker_id)) throw new ProtocolError("invalid_input", "Invalid expected.worker_id.");
    const fence = string(exp, "fence", 64);
    if (!/^[0-9a-f]{16,64}$/.test(fence)) throw new ProtocolError("invalid_input", "Invalid expected.fence.");
    out.expected = {
      worker_id,
      fence,
      ...(exp.room_id === undefined ? {} : { room_id: string(exp, "room_id", 128) }),
      ...(exp.keeper_inbox === undefined ? {} : { keeper_inbox: string(exp, "keeper_inbox", 128) }),
      ...(exp.contributing_rooms === undefined ? {} : { contributing_rooms: roomIdList(exp.contributing_rooms) })
    };
  }
  return out;
}

function batchModelRows(raw: unknown, withConfirmation: boolean): Array<BatchPreviewInput & { confirmation?: string }> {
  if (!Array.isArray(raw) || raw.length > MAX_BATCH_ITEMS) {
    throw new ProtocolError("invalid_input", `items must be an array of at most ${MAX_BATCH_ITEMS} rows.`);
  }
  return raw.map((entry) => {
    const row = object(entry, withConfirmation ? ["worker_id", "confirmation", "edit"] : ["worker_id", "edit"]);
    const worker_id = string(row, "worker_id", 64);
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(worker_id)) throw new ProtocolError("invalid_input", "Invalid worker id.");
    const edit = parseModelEditArg(row.edit, ["model", "effort", "expected"]);
    if (!edit.expected || edit.expected.worker_id !== worker_id) {
      throw new ProtocolError("invalid_input", "Each row must carry the worker and fence it displayed.");
    }
    const parsed = { worker_id, edit: edit as BatchPreviewInput["edit"] };
    if (!withConfirmation) return parsed;
    const confirmation = string(row, "confirmation", 128);
    if (!/^[0-9a-f]{16,128}$/.test(confirmation)) throw new ProtocolError("invalid_input", "Invalid confirmation token.");
    return { ...parsed, confirmation };
  });
}

function parseRequest(name: ActionName, value: unknown): Request {
  const root = object(value, ["request_id", "args", "confirmed"]);
  const requestId = string(root, "request_id", 128);
  if (!/^[A-Za-z0-9._-]+$/.test(requestId)) throw new ProtocolError("invalid_input", "Invalid request_id.");
  if (root.confirmed !== undefined && root.confirmed !== true) {
    throw new ProtocolError("invalid_input", "When present, confirmed must be true.");
  }
  const confirmed = root.confirmed === true;
  const scope = (args: Args) => string(args, "room_id");
  let input: ActionInput;
  switch (name) {
    case "blocker.confirm": {
      const args = object(root.args, ["room_id", "blocker_id"]);
      const blocker_id = string(args, "blocker_id");
      // The service also accepts ALL. A portal decision always targets one blocker.
      if (!/^B[1-9][0-9]*$/.test(blocker_id)) throw new ProtocolError("invalid_input", "Choose one blocker.");
      input = { name, args: { room_id: scope(args), blocker_id } };
      break;
    }
    case "blocker.answer": {
      const args = object(root.args, ["room_id", "blocker_id", "body"]);
      input = { name, args: { room_id: scope(args), blocker_id: string(args, "blocker_id"), body: messageBody(args) } };
      break;
    }
    case "room.message": {
      const args = object(root.args, ["room_id", "body", "to_agent_id", "to_agent_ids", "delivery_hint"]);
      if (args.to_agent_id !== undefined && args.to_agent_ids !== undefined) {
        throw new ProtocolError("invalid_input", "Use either to_agent_id or to_agent_ids, not both.");
      }
      let toAgentIds: string[] | undefined;
      if (args.to_agent_ids !== undefined) {
        if (!Array.isArray(args.to_agent_ids) || args.to_agent_ids.length === 0 || args.to_agent_ids.length > 64) {
          throw new ProtocolError("invalid_input", "to_agent_ids must be a non-empty array of at most 64 member ids.");
        }
        const seen = new Set<string>();
        toAgentIds = [];
        for (const item of args.to_agent_ids) {
          if (typeof item !== "string" || !item.length || item.length > 256 || item.includes("\0")) {
            throw new ProtocolError("invalid_input", "Each to_agent_ids entry must be a non-empty string of at most 256 characters.");
          }
          if (!seen.has(item)) {
            seen.add(item);
            toAgentIds.push(item);
          }
        }
      }
      let deliveryHint: "normal" | "interrupt" | undefined;
      if (args.delivery_hint !== undefined) {
        if (args.delivery_hint !== "normal" && args.delivery_hint !== "interrupt") {
          throw new ProtocolError("invalid_input", "delivery_hint must be normal or interrupt.");
        }
        deliveryHint = args.delivery_hint;
      }
      input = { name, args: { room_id: scope(args), body: messageBody(args),
        ...(args.to_agent_id === undefined ? {} : { to_agent_id: string(args, "to_agent_id") }),
        ...(toAgentIds === undefined ? {} : { to_agent_ids: toAgentIds }),
        ...(deliveryHint === undefined ? {} : { delivery_hint: deliveryHint }) } };
      break;
    }
    case "room.invite": {
      const args = object(root.args, ["room_id", "harness", "restricted"]);
      const harness = string(args, "harness", 20) as LaunchAgent;
      if (!LAUNCH_AGENTS.includes(harness) || (args.restricted !== undefined && typeof args.restricted !== "boolean")) {
        throw new ProtocolError("invalid_input", "Choose a supported harness and a boolean restricted mode.");
      }
      input = { name, args: { room_id: scope(args), harness, restricted: args.restricted === true } };
      break;
    }
    case "room.start": {
      const args = object(root.args, ["path", "agents", "restricted", "create_folder", "keeper", "keeper_inbox"]);
      const folderPath = string(args, "path", 1024);
      if (args.restricted !== undefined && typeof args.restricted !== "boolean") {
        throw new ProtocolError("invalid_input", "When present, restricted must be true or false.");
      }
      if (args.create_folder !== undefined && typeof args.create_folder !== "boolean") {
        throw new ProtocolError("invalid_input", "When present, create_folder must be true or false.");
      }
      let agents: LaunchAgent[] | undefined;
      if (args.agents !== undefined) {
        if (!Array.isArray(args.agents) || args.agents.length === 0 || args.agents.length > LAUNCH_AGENTS.length) {
          throw new ProtocolError("invalid_input", "agents must be a non-empty list of supported harnesses.");
        }
        const seen = new Set<string>();
        agents = [];
        for (const item of args.agents) {
          if (typeof item !== "string" || !LAUNCH_AGENTS.includes(item as LaunchAgent)) {
            throw new ProtocolError("invalid_input", `Unsupported harness ${JSON.stringify(item)}.`);
          }
          if (!seen.has(item)) {
            seen.add(item);
            agents.push(item as LaunchAgent);
          }
        }
      }
      let keeper: string | null | undefined;
      if (args.keeper !== undefined) {
        keeper = args.keeper === null ? null : string(args, "keeper", 80);
      }
      if ((keeper === null || keeper === undefined) && args.keeper_inbox !== undefined) {
        throw new ProtocolError("invalid_input", "keeper_inbox requires a keeper alias.");
      }
      input = {
        name,
        args: {
          path: folderPath,
          ...(agents ? { agents } : {}),
          restricted: args.restricted === true,
          create_folder: args.create_folder === true,
          ...(keeper !== undefined ? { keeper } : {}),
          ...(args.keeper_inbox !== undefined ? { keeper_inbox: string(args, "keeper_inbox", 128) } : {})
        }
      };
      break;
    }
    case "room.down.preview": {
      input = { name, args: { room_id: scope(object(root.args, ["room_id"])) } };
      break;
    }
    case "room.down": {
      const args = object(root.args, ["room_id", "confirmation"]);
      input = { name, args: { room_id: scope(args), confirmation: string(args, "confirmation", 128) } };
      break;
    }
    case "room.down.cancel":
    case "room.reopen": {
      // The shutdown the operator was shown: a later one is not what was confirmed.
      const args = object(root.args, ["room_id", "attempt"]);
      input = { name, args: { room_id: scope(args), attempt: string(args, "attempt", 128) } };
      break;
    }
    case "room.archive":
    case "room.restore": {
      const args = object(root.args, ["room_id"]);
      input = { name, args: { room_id: scope(args) } };
      break;
    }
    case "room.delete": {
      const args = object(root.args, ["room_id", "name"]);
      input = { name, args: { room_id: scope(args), name: string(args, "name", 512) } };
      break;
    }
    case "room.close": {
      const args = object(root.args, ["room_id", "name", "then", "members"]);
      const then = string(args, "then", 16);
      if (then !== "archive" && then !== "delete") throw new ProtocolError("invalid_input", "Invalid then.");
      const members = string(args, "members", 16);
      if (!/^[0-9a-f]{16}$/.test(members)) throw new ProtocolError("invalid_input", "Invalid members.");
      input = { name, args: { room_id: scope(args), name: string(args, "name", 512), then, members } };
      break;
    }
    case "portal.restart": {
      const args = object(root.args, ["build"]);
      input = { name, args: { build: string(args, "build", 200) } };
      break;
    }
    case "portal.update.check": {
      object(root.args, []);
      input = { name, args: {} };
      break;
    }
    case "portal.update.build":
    case "portal.update.discard": {
      const args = object(root.args, ["to"]);
      input = { name, args: { to: commit(args, "to") } };
      break;
    }
    case "portal.update.install": {
      const args = object(root.args, ["from", "to", "confirm"]);
      const confirm = string(args, "confirm", 16);
      if (!/^[0-9a-f]{16}$/.test(confirm)) throw new ProtocolError("invalid_input", "Invalid confirm.");
      input = { name, args: { from: commit(args, "from"), to: commit(args, "to"), confirm } };
      break;
    }
    case "worker.ack_reminder": {
      const args = object(root.args, ["room_id", "worker_id", "token"]);
      const worker_id = string(args, "worker_id", 48);
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(worker_id)) throw new ProtocolError("invalid_input", "Invalid worker_id.");
      const token = string(args, "token", 64);
      if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new ProtocolError("invalid_input", "Invalid token.");
      input = { name, args: { room_id: scope(args), worker_id, token } };
      break;
    }
    case "worker.set_model": {
      const args = object(root.args, ["worker_id", "model", "mode", "fence", "room_id"]);
      const worker_id = string(args, "worker_id", 48);
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(worker_id)) throw new ProtocolError("invalid_input", "Invalid worker_id.");
      const mode = args.mode;
      if (mode !== "next_turn" && mode !== "restart_same_session" && mode !== "restart_fresh" && mode !== "cancel_queued") {
        throw new ProtocolError("invalid_input", "Choose next_turn, restart_same_session, restart_fresh, or cancel_queued.");
      }
      const model = args.model === null || args.model === undefined ? null : string(args, "model", 128);
      if (mode !== "cancel_queued" && args.model === undefined) {
        throw new ProtocolError("invalid_input", "Provide a model id or null to reset to default.");
      }
      input = {
        name,
        args: {
          worker_id,
          model,
          mode,
          fence: string(args, "fence", 64),
          ...(args.room_id === undefined ? {} : { room_id: scope(args) })
        }
      };
      break;
    }
    case "worker.stop_remove": {
      const args = object(root.args, ["room_id", "worker_id", "agent_id", "joined_at", "worker"]);
      const worker_id = string(args, "worker_id", 48);
      const worker = string(args, "worker", 16);
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(worker_id) || !/^[a-f0-9]{16}$/.test(worker)) {
        throw new ProtocolError("invalid_input", "Invalid worker confirmation.");
      }
      input = { name, args: { room_id: scope(args), worker_id, worker,
        agent_id: string(args, "agent_id"), joined_at: string(args, "joined_at", 64) } };
      break;
    }
    case "worker.remove": {
      const args = object(root.args, ["room_id", "worker_id"]);
      const worker_id = string(args, "worker_id", 48);
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(worker_id)) throw new ProtocolError("invalid_input", "Invalid worker_id.");
      input = { name, args: { room_id: scope(args), worker_id } };
      break;
    }
    case "room.up": {
      const args = object(root.args, ["room_id", "worker_id"]);
      const workerId = string(args, "worker_id", 48);
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(workerId)) throw new ProtocolError("invalid_input", "Invalid worker_id.");
      input = { name, args: { room_id: scope(args), worker_id: workerId } };
      break;
    }
    case "keeper.message": {
      const args = object(root.args, ["alias", "body", "inbox"]);
      input = {
        name,
        args: {
          alias: string(args, "alias", 80),
          body: messageBody(args),
          ...(args.inbox === undefined ? {} : { inbox: string(args, "inbox") })
        }
      };
      break;
    }
    case "keeper.unassign": {
      const args = object(root.args, ["room_id", "alias", "move_fence"]);
      input = {
        name,
        args: {
          room_id: scope(args),
          alias: string(args, "alias", 80),
          ...(args.move_fence === undefined ? {} : { move_fence: parseMoveFence(args.move_fence) })
        }
      };
      break;
    }
    case "member.remove": {
      const args = object(root.args, ["room_id", "agent_id", "joined_at"]);
      input = { name, args: { room_id: scope(args), agent_id: string(args, "agent_id"), joined_at: string(args, "joined_at", 64) } };
      break;
    }
    case "member.detach": {
      const args = object(root.args, ["room_id", "agent_id", "joined_at", "owner_room_id", "fence"]);
      const fence = string(args, "fence", 32);
      if (!/^[0-9a-f]{32}$/.test(fence)) throw new ProtocolError("invalid_input", "Invalid detach fence.");
      input = {
        name,
        args: {
          room_id: scope(args),
          agent_id: string(args, "agent_id"),
          joined_at: string(args, "joined_at", 64),
          owner_room_id: string(args, "owner_room_id", 128),
          fence
        }
      };
      break;
    }
    case "keeper.assign": {
      const args = object(root.args, ["room_id", "alias", "if_unassigned", "inbox", "move_fence"]);
      if (args.if_unassigned !== undefined && args.if_unassigned !== true) {
        throw new ProtocolError("invalid_input", "When present, if_unassigned must be true.");
      }
      const alias = args.alias === null ? null : string(args, "alias");
      if (alias === null && (args.if_unassigned !== undefined || args.inbox !== undefined)) {
        throw new ProtocolError("invalid_input", "Clearing a keeper takes no if_unassigned or inbox.");
      }
      const inbox = args.inbox === undefined ? undefined : string(args, "inbox", 128);
      const moveFence = args.move_fence === undefined ? undefined : parseMoveFence(args.move_fence);
      if (moveFence !== undefined && alias !== null && inbox === undefined) {
        throw new ProtocolError("invalid_input", "A fenced keeper assignment requires the destination inbox.");
      }
      input = { name, args: { room_id: scope(args), alias,
        ...(args.if_unassigned === true ? { if_unassigned: true as const } : {}),
        ...(inbox === undefined ? {} : { inbox }),
        ...(moveFence === undefined ? {} : { move_fence: moveFence }) } };
      break;
    }
    case "keeper.open": {
      const args = object(root.args, ["alias", "harness"]);
      input = { name, args: { alias: string(args, "alias", 80), harness: string(args, "harness", 20) } };
      break;
    }
    case "keeper.start": {
      const args = object(root.args, ["alias", "harness", "full", "model"]);
      if (args.harness !== undefined && args.harness !== "claude" && args.harness !== "codex")
        throw new ProtocolError("invalid_input", "Choose claude or codex.");
      if (args.full !== undefined && typeof args.full !== "boolean") {
        throw new ProtocolError("invalid_input", "When present, full must be true or false.");
      }
      const model = normalizeKeeperStartModel(args.model);
      input = {
        name,
        args: {
          alias: string(args, "alias", 80),
          harness: args.harness ?? "claude",
          full: args.full === true,
          ...(model !== undefined ? { model } : {})
        }
      };
      break;
    }
    case "keeper.restart":
    case "keeper.stop": {
      const args = object(root.args, ["alias"]);
      input = { name, args: { alias: string(args, "alias", 80) } };
      break;
    }
    case "keeper.remote_control": {
      const args = object(root.args, ["alias", "mode", "enabled", "worker_id", "generation", "session_id", "expected_version", "inbox"]);
      let enabled: boolean;
      if (args.mode !== undefined) {
        if (args.enabled !== undefined) {
          throw new ProtocolError("invalid_input", "Specify mode (on or off), not both mode and enabled.");
        }
        if (args.mode !== "on" && args.mode !== "off") {
          throw new ProtocolError("invalid_input", "Choose on or off for remote control.");
        }
        enabled = args.mode === "on";
      } else if (typeof args.enabled === "boolean") {
        enabled = args.enabled;
      } else {
        throw new ProtocolError("invalid_input", "Choose on or off for remote control.");
      }
      if (typeof args.generation !== "number" || !Number.isSafeInteger(args.generation) || args.generation < 1) {
        throw new ProtocolError("invalid_input", "generation must be a positive integer.");
      }
      if (typeof args.expected_version !== "number" || !Number.isSafeInteger(args.expected_version) || args.expected_version < 0) {
        throw new ProtocolError("invalid_input", "expected_version must be a non-negative integer.");
      }
      input = {
        name,
        args: {
          alias: string(args, "alias", 80),
          enabled,
          worker_id: string(args, "worker_id", 80),
          generation: args.generation,
          session_id: string(args, "session_id", 200),
          expected_version: args.expected_version,
          ...(args.inbox === undefined ? {} : { inbox: string(args, "inbox", 128) })
        }
      };
      break;
    }
    case "keeper.rename": {
      const args = object(root.args, ["alias", "new_alias", "inbox"]);
      input = { name, args: { alias: string(args, "alias", 80), new_alias: string(args, "new_alias", 80),
        ...(args.inbox === undefined ? {} : { inbox: string(args, "inbox") }) } };
      break;
    }
    case "keeper.remove": {
      const args = object(root.args, ["alias", "inbox"]);
      input = { name, args: { alias: string(args, "alias", 80),
        ...(args.inbox === undefined ? {} : { inbox: string(args, "inbox") }) } };
      break;
    }
    case "goal.confirm": {
      const args = object(root.args, ["room_id", "goal_id"]);
      input = { name, args: { room_id: scope(args), goal_id: string(args, "goal_id") } };
      break;
    }
    case "goal.close": {
      const args = object(root.args, ["room_id", "goal_id", "status", "evidence"]);
      if (args.status !== "done" && args.status !== "failed" && args.status !== "withdrawn") {
        throw new ProtocolError("invalid_input", "Choose done, failed or withdrawn.");
      }
      input = { name, args: { room_id: scope(args), goal_id: string(args, "goal_id"), status: args.status, evidence: string(args, "evidence", 4096) } };
      break;
    }
    case "map.place_patch": {
      const args = object(root.args, [
        "world_id", "layout_version", "topology_revision", "conversation_inbox", "expected_version", "x", "y"
      ]);
      const world_id = string(args, "world_id", 64);
      const conversation_inbox = string(args, "conversation_inbox", 128);
      if (typeof args.layout_version !== "number" || !Number.isSafeInteger(args.layout_version) || args.layout_version < 1) {
        throw new ProtocolError("invalid_input", "layout_version must be a positive integer.");
      }
      if (typeof args.topology_revision !== "number" || !Number.isSafeInteger(args.topology_revision) || args.topology_revision < 0) {
        throw new ProtocolError("invalid_input", "topology_revision must be a non-negative integer.");
      }
      if (typeof args.expected_version !== "number" || !Number.isSafeInteger(args.expected_version) || args.expected_version < 1) {
        throw new ProtocolError("invalid_input", "expected_version must be a positive integer.");
      }
      if (typeof args.x !== "number" || !Number.isFinite(args.x) || typeof args.y !== "number" || !Number.isFinite(args.y)) {
        throw new ProtocolError("invalid_input", "x and y must be finite numbers.");
      }
      input = {
        name,
        args: {
          world_id,
          layout_version: args.layout_version,
          topology_revision: args.topology_revision,
          conversation_inbox,
          expected_version: args.expected_version,
          x: args.x,
          y: args.y
        }
      };
      break;
    }
    case "room.set_roles": {
      const args = object(root.args, ["rooms"]);
      if (!Array.isArray(args.rooms) || args.rooms.length === 0 || args.rooms.length > 64) {
        throw new ProtocolError("invalid_input", "rooms must be a non-empty array of at most 64 rooms.");
      }
      const rooms = parseRoleRooms(args.rooms);
      input = { name, args: { rooms } };
      break;
    }
    case "models.preview":
    case "models.apply": {
      const parseModelScope = (rawScope: unknown): ModelScope => {
        const s = object(rawScope, ["worker", "harness"]);
        const hasWorker = s.worker !== undefined;
        const hasHarness = s.harness !== undefined;
        if (hasWorker === hasHarness) throw new ProtocolError("invalid_input", "scope must specify exactly one of worker or harness.");
        if (hasWorker) {
          const worker = string(s, "worker", 64);
          if (!/^[a-z0-9][a-z0-9._-]*$/.test(worker)) throw new ProtocolError("invalid_input", "Invalid worker id.");
          return { worker };
        }
        const harness = string(s, "harness", 32);
        if (!["claude", "codex", "grok", "antigravity", "opencode"].includes(harness)) {
          throw new ProtocolError("invalid_input", "Invalid harness.");
        }
        return { harness: harness as Harness };
      };
      const parseModelEdit = (rawEdit: unknown): PortalModelEdit => parseModelEditArg(rawEdit);
      if (name === "models.preview") {
        const args = object(root.args, ["scope", "edit"]);
        const scopeVal = parseModelScope(args.scope);
        const editVal = args.edit === undefined ? undefined : parseModelEdit(args.edit);
        input = { name, args: { scope: scopeVal, ...(editVal === undefined ? {} : { edit: editVal }) } };
      } else {
        const args = object(root.args, ["scope", "edit", "confirmation"]);
        const scopeVal = parseModelScope(args.scope);
        const editVal = parseModelEdit(args.edit);
        const confirmation = string(args, "confirmation", 128);
        if (!/^[0-9a-f]{16,128}$/.test(confirmation)) throw new ProtocolError("invalid_input", "Invalid confirmation token.");
        input = { name, args: { scope: scopeVal, edit: editVal, confirmation } };
      }
      break;
    }
    case "models.batch_preview": {
      const args = object(root.args, ["items"]);
      const items = batchModelRows(args.items, false);
      if (!items.length) throw new ProtocolError("invalid_input", "Preview at least one row.");
      input = { name, args: { items } };
      break;
    }
    case "models.batch_apply": {
      const args = object(root.args, ["items", "role_batches", "confirmed_restart_workers"]);
      const items = batchModelRows(args.items ?? [], true) as PortalSettingsBatchInput["items"];
      let role_batches: PortalRoomRolesBatchItem[] | undefined;
      if (args.role_batches !== undefined) {
        if (!Array.isArray(args.role_batches) || args.role_batches.length > 64) {
          throw new ProtocolError("invalid_input", "role_batches must be an array of at most 64 rooms.");
        }
        role_batches = parseRoleRooms(args.role_batches);
      }
      let confirmed_restart_workers: string[] | undefined;
      if (args.confirmed_restart_workers !== undefined) {
        if (!Array.isArray(args.confirmed_restart_workers) || args.confirmed_restart_workers.length > MAX_BATCH_ITEMS) {
          throw new ProtocolError("invalid_input", "confirmed_restart_workers must be an array of worker ids.");
        }
        confirmed_restart_workers = args.confirmed_restart_workers.map((id) => {
          if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(id) || id.length > 64) {
            throw new ProtocolError("invalid_input", "Invalid restart worker id.");
          }
          return id;
        });
      }
      if (!items.length && !role_batches?.length) throw new ProtocolError("invalid_input", "Nothing to apply.");
      input = { name, args: { items, ...(role_batches ? { role_batches } : {}),
        ...(confirmed_restart_workers ? { confirmed_restart_workers } : {}) } };
      break;
    }
    case "models.batch_status": {
      const args = object(root.args, ["operation_id"]);
      const operation_id = string(args, "operation_id", 128);
      if (!/^[A-Za-z0-9._-]+$/.test(operation_id)) throw new ProtocolError("invalid_input", "Invalid operation_id.");
      input = { name, args: { operation_id } };
      break;
    }
    case "models.result": {
      const args = object(root.args, ["confirmation"]);
      const confirmation = string(args, "confirmation", 128);
      if (!/^[0-9a-f]{16,128}$/.test(confirmation)) throw new ProtocolError("invalid_input", "Invalid confirmation token.");
      input = { name, args: { confirmation } };
      break;
    }
    case "models.refresh": {
      const args = object(root.args, ["worker_id", "fence"]);
      const worker_id = string(args, "worker_id", 64);
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(worker_id)) throw new ProtocolError("invalid_input", "Invalid worker_id.");
      const fence = string(args, "fence", 64);
      if (!/^[0-9a-f]{16,64}$/.test(fence)) throw new ProtocolError("invalid_input", "Invalid fence.");
      input = { name, args: { worker_id, fence } };
      break;
    }
    default: {
      const args = object(root.args, name === "worker.stop" ? ["worker_id", "room_id", "desired_version"]
        : name === "worker.resume" ? ["worker_id", "room_id", "desired_version", "record"]
          : name === "worker.restart" ? ["worker_id", "room_id", "desired_version", "record", "fresh"] : ["worker_id"]);
      const id = string(args, "worker_id", 48);
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) throw new ProtocolError("invalid_input", "Invalid worker_id.");
      let expected: { room_id?: string; desired_version?: number } = {};
      if (args.room_id !== undefined || args.desired_version !== undefined) {
        if (typeof args.desired_version !== "number" || !Number.isSafeInteger(args.desired_version) || args.desired_version < 0) {
          throw new ProtocolError("invalid_input", "An exact worker request needs a desired version.");
        }
        expected = { room_id: scope(args), desired_version: args.desired_version };
      }
      // A start from a stopped worker's menu is an exact request: this record, in this room, in this state.
      // A new conversation is asked for only that way.
      const start = name === "worker.resume" ? expected.room_id !== undefined : args.fresh !== undefined;
      if (name !== "worker.stop" && !start && (expected.room_id !== undefined || args.record !== undefined)) {
        throw new ProtocolError("invalid_input", "Unexpected worker arguments.");
      }
      if (start && (expected.room_id === undefined || (args.fresh !== undefined && args.fresh !== 1))) {
        throw new ProtocolError("invalid_input", "A start needs the worker's room, desired version and record.");
      }
      input = { name, args: { worker_id: id, ...expected, ...(start ? { record: string(args, "record", 64) } : {}),
        ...(args.fresh === 1 ? { fresh: true as const } : {}) } };
    }
  }
  return { requestId, confirmed, input };
}

function errorReply(error: unknown): PortalActionReply {
  if (isProtocolError(error)) {
    const status = error.code.endsWith("_not_found") || error.code === "folder_missing" ? 404 :
      error.code === "operator_only" || error.code === "unknown_member" || error.code === "outside_home" ? 403 :
        error.code === "invalid_input" || error.code === "invalid_body" || error.code === "message_too_large" ? 400 : 409;
    return actionFailure(status, error.code, error.message);
  }
  if (isSqliteBusy(error)) return actionFailure(503, "state_busy", "Room or worker state is busy. Check status before retrying.");
  return actionFailure(500, "internal_error", "The action could not finish. Check its status before retrying.");
}

const REQUEST_TTL_MS = 60_000;
const MAX_REQUESTS = 1024;
const OBSERVER_IDLE_MS = 10 * 60_000;

export class PortalActions {
  private readonly observer = createChatIdentity();
  private readonly requests = new Map<string, { fingerprint: string; result: Promise<PortalActionReply>; expires: number }>();
  private readonly rooms = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private service: TalkingStickService | undefined;
  private commands: TalkingStickCommands | undefined;
  private closed = false;
  private readonly shutdown: PortalShutdown;

  constructor(private readonly dataDir: string, private readonly declared: ReadonlySet<string>,
    private readonly now: () => number = Date.now, private readonly idleMs = OBSERVER_IDLE_MS,
    private readonly openKeeper: typeof openKeeperSession = openKeeperSession,
    private readonly operator: DerivedIdentity = deriveHumanCliIdentity(),
    private readonly portal?: PortalRuntime) { this.shutdown = new PortalShutdown(dataDir, operator); }

  async run(name: string, value: unknown, allowed: ReadonlySet<string> = this.declared): Promise<PortalActionReply> {
    if (this.closed) return actionFailure(503, "portal_closed", "Portal is shutting down.");
    if (!Object.hasOwn(actionInfo, name)) return actionFailure(404, "action_not_found", "Unknown portal action.");
    if (!allowed.has(name)) return actionFailure(403, "undeclared_action", "This theme did not declare the action.");
    const action = name as ActionName;
    let request: Request;
    try { request = parseRequest(action, value); } catch (error) { return errorReply(error); }
    if (actionInfo[action] && !request.confirmed) {
      return actionFailure(409, "confirmation_required", "Confirm this action before running it.");
    }
    if (request.input.name === "worker.set_model" &&
        (request.input.args.mode === "restart_same_session" || request.input.args.mode === "restart_fresh") &&
        !request.confirmed) {
      return actionFailure(
        409,
        "confirmation_required",
        request.input.args.mode === "restart_fresh"
          ? "Confirm restarting this worker into a brand-new conversation (prior session context will be cleared)."
          : "Confirm gracefully restarting this worker into the same conversation to apply the model change."
      );
    }

    const now = this.now();
    for (const [key, entry] of this.requests) if (entry.expires <= now) this.requests.delete(key);
    const isDurableBatch = request.input.name === "models.batch_apply";
    const fingerprint = createHash("sha256").update(JSON.stringify(
      isDurableBatch ? { input: request.input, confirmed: request.confirmed } : request.input
    )).digest("hex");
    const previous = this.requests.get(request.requestId);
    if (previous) {
      return previous.fingerprint === fingerprint ? previous.result
        : actionFailure(409, "request_id_conflict", "This request_id was used for a different action or arguments.");
    }
    if (this.requests.size >= MAX_REQUESTS) {
      return actionFailure(429, "too_many_actions", "Too many recent actions. Try again in a minute.");
    }
    // Reserve before invoking any command, including across asynchronous wakes.
    // Keep failures too: a send may commit before a transport reports an error.
    // Durable batch_apply reconciles by SQLite operation_id once settled so replays return current live status.
    const result = Promise.resolve().then(() => this.execute(request.input, request.confirmed, request.requestId)).then(
      (value): PortalActionReply => ({ status: 200, body: { ok: true, result: value } }),
      errorReply
    ).finally(() => {
      if (isDurableBatch) {
        if (this.requests.get(request.requestId) === entry) this.requests.delete(request.requestId);
      } else {
        entry.expires = this.now() + REQUEST_TTL_MS;
      }
    });
    const entry = { fingerprint, result, expires: Infinity };
    this.requests.set(request.requestId, entry);
    return result;
  }

  private roomCommands(): TalkingStickCommands {
    if (!this.commands) {
      this.service = new TalkingStickService({ dataDir: this.dataDir, wakeTransport: createSystemWakeTransport(),
        nativeWakeTransport: createSystemNativeWakeTransport() });
      this.commands = new TalkingStickCommands(this.service);
    }
    return this.commands;
  }

  private observeRoom(roomId: string, commands: TalkingStickCommands): void {
    const { room, members } = commands.getRoomState({ room_id: roomId, read_only: true });
    // Reapply the shared observer join if an operator removed the membership.
    if (!this.rooms.has(roomId) || !members.some(member => member.agent_id === this.observer.agent_id)) {
      commands.joinPath(this.observer, { context_path: room.canonical_path, room_id: roomId });
    }
    this.rooms.set(roomId, this.now() + this.idleMs);
    this.scheduleObserverExpiry();
  }

  private scheduleObserverExpiry(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.closed || this.rooms.size === 0) return;
    const earliest = Math.min(...this.rooms.values());
    this.timer = setTimeout(() => {
      const now = this.now();
      for (const [roomId, expires] of this.rooms) if (expires <= now) this.leaveRoom(roomId);
      this.scheduleObserverExpiry();
    }, Math.max(1, earliest - this.now()));
    this.timer.unref();
  }

  private leaveRoom(roomId: string): void {
    try {
      this.commands?.leaveRoom(this.observer, { room_id: roomId });
    } catch (error) {
      if (!this.closed && isSqliteBusy(error)) {
        this.rooms.set(roomId, this.now() + 1000);
        return;
      }
    }
    this.rooms.delete(roomId);
  }

  private async execute(input: ActionInput, confirmed: boolean, requestId: string): Promise<unknown> {
    if (input.name === "portal.restart") {
      const portal = this.portal;
      if (!portal?.restart) {
        throw new ProtocolError("unknown_target", "This portal cannot restart itself. Stop it and run `rooms portal` again.");
      }
      // The operator restarts onto the build they were shown. A different one on disk is shown first.
      const disk = portal.diskBuild();
      if (portal.update?.installing()) {
        throw new ProtocolError("target_active", "An update is being installed. The portal restarts by itself when it is done.");
      }
      if (disk.id !== input.args.build) {
        throw new ProtocolError("invalid_input", "The build on disk changed. Look at what is there now, then restart.");
      }
      await portal.restart(disk.id);
      return { restarting: true, from: portal.build.label, to: disk.label };
    }
    if (input.name === "portal.update.check" || input.name === "portal.update.build" ||
        input.name === "portal.update.discard" || input.name === "portal.update.install") {
      const update = this.portal?.update;
      if (!update) throw new ProtocolError("unknown_target", "This installation is not updated from the portal.");
      if (input.name === "portal.update.check") return update.check();
      if (input.name === "portal.update.install") return update.install(input.args);
      return input.name === "portal.update.build" ? update.build(input.args.to) : update.discard(input.args.to);
    }
    if (input.name === "room.invite") {
      const { room_id, harness, worker_id, worker_action, restricted, event_seq } =
        await inviteHeadlessFromPortal(this.roomCommands(), this.dataDir, this.operator, input.args, {
          confirmFullAccess: dataDir => confirmPortalHeadlessAccess(dataDir, confirmed)
        });
      return { room_id, harness, worker_id, worker_action, restricted, event_seq };
    }
    if (input.name === "room.start") {
      return startPortalRoom(this.roomCommands(), this.dataDir, this.operator, input.args, {
        confirmFullAccess: dataDir => confirmPortalHeadlessAccess(dataDir, confirmed)
      });
    }
    if (input.name === "room.archive" || input.name === "room.restore") {
      const room = changeRoomArchive(this.roomCommands(), this.dataDir, this.operator, {
        room_id: input.args.room_id, archived: input.name === "room.archive" });
      return { room_id: room.room_id, archived_at: room.archived_at ?? null };
    }
    if (input.name === "room.down.preview") return this.shutdown.preview(this.roomCommands(), input.args.room_id);
    if (input.name === "room.down") return this.shutdown.start(this.roomCommands(), input.args.room_id, input.args.confirmation);
    if (input.name === "room.down.cancel") return this.shutdown.cancel(this.roomCommands(), input.args.room_id, input.args.attempt);
    if (input.name === "room.reopen") {
      const room = reopenDownRoom(this.roomCommands(), this.dataDir, this.operator, input.args);
      return { room_id: room.room_id, lifecycle: room.lifecycle ?? null };
    }
    if (input.name === "map.place_patch") {
      this.roomCommands();
      return this.service!.placeKeeperMapPatch({
        agent_id: this.operator.agent_id,
        ...input.args
      });
    }
    if (input.name === "room.delete") {
      return retirePortalRoom(this.roomCommands(), this.dataDir, input.args);
    }
    if (input.name === "room.close") {
      const commands = this.roomCommands();
      // The portal's observer does the removing, so it has to be in the room. An archived room has nobody
      // left to tell or remove: deleting it clears only its kept worker records, and nobody joins it for that.
      const archived = Boolean(commands.getRoomState({ room_id: input.args.room_id, read_only: true }).room.archived_at);
      if (!archived) this.observeRoom(input.args.room_id, commands);
      return closePortalRoom(commands, this.dataDir, { operator: this.operator, ...(archived ? {} : { observer: this.observer }) },
        input.args, { now: this.now });
    }
    if (input.name === "worker.ack_reminder") {
      return steerHeldDeliveryFromPortal(this.dataDir, this.operator, input.args, { now: this.now });
    }
    if (input.name === "worker.set_model") {
      if (!this.operator.agent_id.startsWith("human:")) {
        throw new ProtocolError("operator_only", "Only the operator can change a worker's model.");
      }
      const state = inspectServerState(this.dataDir);
      if (state.kind !== "ready") throw new ProtocolError("invalid_input", "Worker state is unavailable.");
      const store = new ServerStore(serverDatabasePath(state.root.dir));
      try {
        const targetWorker = store.worker(input.args.worker_id);
        const targetSpec = targetWorker ? JSON.parse(targetWorker.spec_json) as WorkerSpec : null;
        const requiredCap = targetSpec ? requiredModelCapability(targetSpec.harness) : "worker_model";
        const lockPath = `${state.root.dir}/owner.lock`;
        const owner = readServerOwnerLock(lockPath);
        if (typeof owner === "object" && systemProcessLiveness()(owner.pid, owner.process_started_at) === "alive" &&
            !(owner.capabilities ?? []).includes(requiredCap)) {
          throw new ProtocolError(
            "daemon_upgrade_required",
            modelUpgradeMessage(targetSpec?.harness)
          );
        }
        return requestWorkerModelChange(store, {
          worker_id: input.args.worker_id,
          model: input.args.model,
          mode: input.args.mode,
          fence: input.args.fence,
          request_id: requestId,
          actor: this.operator.agent_id,
          at: new Date(this.now()).toISOString(),
          roomCheck: (cwd) => {
            const room = this.roomCommands().peekRoomForPath({ context_path: cwd }).room;
            if (input.args.room_id && room?.room_id !== input.args.room_id) {
              throw new ProtocolError("target_active", "The worker no longer belongs to that room.");
            }
            if (room?.archived_at) throw new ProtocolError("room_archived", ARCHIVED_ROOM_WORKER_REASON);
            if (room?.lifecycle === "down") throw new ProtocolError("room_down", "The room is down. Reopen it first.");
            if (room?.lifecycle || room?.move === "moving" || room?.move === "moved") {
              throw new ProtocolError("room_closing", "The room is closing or moving. Try again when it is open.");
            }
          }
        });
      } finally { store.close(); }
    }
    if (input.name === "member.detach") {
      return detachPortalForeignMember(this.roomCommands(), this.dataDir, this.operator, input.args);
    }
    if (input.name === "worker.stop_remove") {
      return stopAndRemovePortalWorker(this.roomCommands(), this.dataDir, this.operator, input.args, { now: this.now });
    }
    if (input.name === "worker.remove") {
      const root = inspectServerState(this.dataDir);
      if (root.kind !== "ready") throw new ProtocolError("invalid_input", "Worker state is unavailable.");
      const store = new ServerStore(serverDatabasePath(root.root.dir));
      try {
        const { room_id, worker_id } = input.args;
        removeStoppedWorker(store, workerStateDirectory(root.root), worker_id, this.operator.agent_id, new Date(this.now()).toISOString(), worker => {
          const cwd = (JSON.parse(worker.spec_json) as WorkerSpec).cwd;
          const current = this.roomCommands().peekRoomForPath({ context_path: cwd }).room;
          if (current?.room_id !== room_id) throw new ProtocolError("invalid_input", "This worker no longer belongs to that room.");
        });
        return { worker_id, removed: true };
      } finally { store.close(); }
    }
    if (input.name === "room.up") {
      return bringWorkerRoomUp(this.roomCommands(), this.dataDir, { worker_id: input.args.worker_id,
        expected_room_id: input.args.room_id, actor: this.operator.agent_id, at: new Date(this.now()).toISOString() });
    }
    if (input.name === "room.set_roles") {
      return applyPortalRoomRoles(this.roomCommands(), this.dataDir, this.operator, input.args.rooms);
    }
    if (input.name === "models.preview") {
      return previewPortalModels(this.roomCommands(), this.dataDir, input.args.scope, input.args.edit);
    }
    if (input.name === "models.apply") {
      return applyPortalModels(this.roomCommands(), this.dataDir, this.operator, input.args.scope, input.args.edit,
        input.args.confirmation, new Date(this.now()).toISOString());
    }
    if (input.name === "models.result") {
      return portalModelResults(this.dataDir, input.args.confirmation);
    }
    if (input.name === "models.batch_preview") {
      return previewPortalModelBatch(this.roomCommands(), this.dataDir, input.args.items);
    }
    if (input.name === "models.batch_apply") {
      // The envelope's request id is the durable operation id: a resend after a lost reply finds the same batch.
      return applyPortalModelBatch(this.roomCommands(), this.dataDir, this.operator, input.args, requestId,
        () => new Date(this.now()), confirmed);
    }
    if (input.name === "models.batch_status") {
      return portalSettingsBatchStatus(this.dataDir, input.args.operation_id, new Date(this.now()).toISOString());
    }
    if (input.name === "models.refresh") {
      return refreshPortalModelCatalog(this.dataDir, this.operator, input.args.worker_id, input.args.fence);
    }
    if (input.name === "worker.resume" || input.name === "worker.restart" || input.name === "worker.pause" || input.name === "worker.stop") {
      const store = new ServerStore(serverDatabasePath(prepareServerRoot(this.dataDir).dir));
      try {
        const args = input.args;
        const { worker_id } = args;
        const current = store.worker(worker_id);
        if (!current) throw new ProtocolError("invalid_input", `No worker named ${worker_id}.`);
        const action = input.name === "worker.resume" ? "resume" : input.name === "worker.restart" ? "restart" :
          input.name === "worker.pause" ? "pause" : "stop";
        if ((action === "restart" || action === "resume") && current.hold_reason) {
          const cwd = (JSON.parse(current.spec_json) as WorkerSpec).cwd;
          const room = this.roomCommands().peekRoomForPath({ context_path: cwd }).room;
          if (room?.lifecycle === "down" && !folderMissing(cwd)) {
            throw new ProtocolError("room_down", `${DOWN_ROOM_WORKER_REASON} Bring the room up first.`);
          }
        }
        // A room that was closed keeps its workers, and they start only once it is restored: every
        // resume and restart is checked against the worker's room in the write that requests it.
        const roomArchived = (cwd: string) => Boolean(this.roomCommands().peekRoomForPath({ context_path: cwd }).room?.archived_at);
        const requestControl = () => requestWorkerControl(store, action, worker_id, this.operator.agent_id,
          new Date(this.now()).toISOString(), args.fresh === true, roomArchived);
        const worker = args.room_id === undefined ? requestControl() : store.transaction(() => {
          const selected = store.worker(worker_id);
          const cwd = selected ? (JSON.parse(selected.spec_json) as WorkerSpec).cwd : "";
          const room = cwd ? this.roomCommands().peekRoomForPath({ context_path: cwd }).room : null;
          if (room?.room_id !== args.room_id || selected?.desired_version !== args.desired_version) {
            throw new ProtocolError("target_active", "The worker changed. Open its menu again.");
          }
          // Started from its menu: the same record and last run it was offered for, still stopped,
          // not held and with nothing of it running, and only into a room that is open. A worker whose
          // conversation was retired shows no hold, as in its status, and a fresh start clears one as
          // it does on the command line; a same-session Start never clears a hold.
          const latest = store.latestGeneration(worker_id);
          // A new conversation is only for a worker whose old one was retired with its room membership.
          // Any other stopped worker keeps its conversation and its holds: that is Start, not this.
          if (args.fresh && !store.stoppedByDeparture(worker_id)) {
            throw new ProtocolError("target_active", "The worker changed. Open its menu again.");
          }
          if (args.record !== undefined && (!selected || args.record !== workerStartFingerprint(selected, latest) ||
              selected.desired !== "stopped" || (!args.fresh && selected.hold_reason) || selected.restart_next || latest?.ended_at === null ||
              store.liveGenerations().some(row => row.worker_id === worker_id))) {
            throw new ProtocolError("target_active", "The worker changed. Open its menu again.");
          }
          if (room?.archived_at) throw new ProtocolError("target_active", ARCHIVED_ROOM_WORKER_REASON);
          if (args.record !== undefined && (room?.lifecycle || room?.move === "moving" || room?.move === "moved")) {
            throw new ProtocolError("room_down", room.lifecycle === "down" ? "The room is down. Reopen it first."
              : "The room is closing or moving. Try again when it is open.");
          }
          return requestControl();
        });
        return { worker_id, desired: worker.desired, desired_version: worker.desired_version, restart_pending: Boolean(worker.restart_next) };
      } finally { store.close(); }
    }
    const commands = this.roomCommands();
    switch (input.name) {
      case "room.message": {
        this.observeRoom(input.args.room_id, commands);
        const sent = await commands.sendMessageAndWake(this.observer, { ...input.args, client_request_id: requestId });
        const outcomes = sent.deliveries ?? [];
        const states = outcomes.map(delivery => delivery.state);
        const delivery_status = sent.held?.length || states.includes("ambiguous") ? "held" :
          states.includes("queued") || outcomes.some(delivery => delivery.status === "pending") ? "queued" :
          outcomes.length > 0 && outcomes.every(delivery => delivery.status === "unreachable" || delivery.state === "failed") ? "refused" : "delivered";
        return { event_seq: sent.event_seq, event_id: sent.event_id, delivery_status };
      }
      case "blocker.confirm": {
        if (!this.operator.agent_id.startsWith("human:")) {
          throw new ProtocolError("operator_only", "Only the operator can keep a blocker from the portal.");
        }
        const { room_id, blocker_id } = input.args;
        const confirmed = commands.confirmBlockers(this.operator, { room_id, blocker_ids: [blocker_id] });
        if (!confirmed.length) throw new ProtocolError("target_active", "This blocker no longer needs review.");
        return { confirmed };
      }
      case "blocker.answer": {
        const { room_id, blocker_id, body } = input.args;
        const sent = await commands.sendMessageAndWake(this.operator, { room_id, resolves: blocker_id, body });
        return { event_seq: sent.event_seq, event_id: sent.event_id, resolves: sent.resolves, deduplicated: sent.deduplicated };
      }
      case "keeper.message":
        return commands.messageKeeper(this.operator, {
          alias: input.args.alias,
          body: input.args.body,
          ...(input.args.inbox === undefined ? {} : { expected_inbox: input.args.inbox })
        });
      case "keeper.open": {
        // The same checks and the same fixed link as `rooms keeper open`. The
        // session registers itself; this only opens it or returns the line to paste.
        const plan = planKeeperOpen({ ...input.args, dataDir: this.dataDir,
          aliasTaken: alias => commands.listKeepers().some(keeper => keeper.alias === alias),
          roomCovers: folder => commands.peekRoomForPath({ context_path: folder }).room !== null });
        const outcome = await this.openKeeper(plan);
        return { alias: plan.alias, harness: plan.harness, app: plan.app, line: plan.line, ...outcome };
      }
      case "keeper.start": {
        // The same checks as `rooms keeper start`: the server starts the session and it registers itself.
        const name = input.args.alias.trim().toLowerCase();
        const registered = commands.listKeepers().find(keeper => keeper.alias === name);
        const started = startServerKeeper(this.dataDir, {
          alias: input.args.alias, actor: this.operator.agent_id, harness: input.args.harness, full: input.args.full,
          ...(input.args.model !== undefined ? { model: input.args.model } : {}),
          registration: registered ? { reachable: registered.reachable } : null,
          roomCovers: folder => commands.peekRoomForPath({ context_path: folder }).room !== null,
          now: () => new Date(this.now()).toISOString()
        });
        return {
          alias: started.keeper.alias,
          harness: started.keeper.harness,
          status: started.status,
          restricted: started.keeper.restricted,
          ...(started.keeper.configured_model ? { configured_model: started.keeper.configured_model } : {}),
          ...(started.keeper.observed_model ? { observed_model: started.keeper.observed_model } : {})
        };
      }
      case "keeper.restart":
      case "keeper.stop": {
        const change = input.name === "keeper.stop" ? stopServerKeeper : restartServerKeeper;
        const keeper = change(this.dataDir, { alias: input.args.alias, actor: this.operator.agent_id,
          now: () => new Date(this.now()).toISOString() });
        return { alias: keeper.alias, desired: keeper.desired };
      }
      case "keeper.remote_control": {
        if (!this.operator.agent_id.startsWith("human:")) {
          throw new ProtocolError("operator_only", "Only an operator can change keeper remote control.");
        }
        const keeper = setServerKeeperRemoteControl(this.dataDir, {
          alias: input.args.alias,
          worker_id: input.args.worker_id,
          generation: input.args.generation,
          session_id: input.args.session_id,
          expected_version: input.args.expected_version,
          enabled: input.args.enabled,
          actor: this.operator.agent_id,
          now: () => new Date(this.now()).toISOString(),
          verifyRegistration: (current) => {
            const registered = commands.listKeepers({ conversationTokens: true })
              .find(entry => entry.alias === current.alias);
            const actualInbox = registered?.conversation_inbox ?? null;
            if (current.registered || registered) {
              if (!registered || !actualInbox || input.args.inbox !== actualInbox) {
                throw new ProtocolError("keeper_changed", "This keeper's registration changed. Refresh and try again.");
              }
            } else if (input.args.inbox !== undefined) {
              throw new ProtocolError("keeper_changed", "This keeper's registration changed. Refresh and try again.");
            }
          }
        });
        return {
          alias: keeper.alias,
          worker_id: keeper.worker_id,
          generation: keeper.generation,
          desired_version: keeper.desired_version,
          remote_desired: keeper.remote_desired,
          remote: keeper.remote
        };
      }
      case "keeper.rename": {
        // `rooms keeper rename`: the same keeper under a new name, and its own session is told.
        const renamed = renameKeeper(this.dataDir, commands, this.operator, { alias: input.args.alias, newAlias: input.args.new_alias,
          ...(input.args.inbox === undefined ? {} : { expectedInbox: input.args.inbox }) });
        const notice = await tellRenamedKeeper(commands, this.operator, renamed);
        return { ...renamed, keeper_told: notice === "delivered", notice };
      }
      case "keeper.remove": {
        // `rooms keeper unregister` from the operator's seat: the inbox goes and its rooms lose their keeper.
        // A keeper the server runs has a session to end first, which is keeper.stop's job.
        const name = input.args.alias.trim().toLowerCase();
        if (listServerKeepers(this.dataDir).some(keeper => keeper.alias === name)) {
          throw new ProtocolError("keeper_changed", "The rooms server runs this keeper. Stop it instead; that removes it too.");
        }
        if (!commands.unregisterKeeper(this.operator, name, input.args.inbox)) {
          throw new ProtocolError("keeper_not_found", "No registered keeper matches that name.");
        }
        return { alias: name, removed: true };
      }
      case "keeper.unassign": {
        const expected = input.args.move_fence ? { move_fence: input.args.move_fence } : undefined;
        commands.setRoomKeeper(this.operator, {
          room_id: input.args.room_id, alias: null, expected_alias: input.args.alias,
          ...(expected ? { expected } : {})
        });
        return { room_id: input.args.room_id, alias: null };
      }
      case "member.remove": {
        this.observeRoom(input.args.room_id, commands);
        return commands.kickMember(this.observer, { room_id: input.args.room_id, target_agent_id: input.args.agent_id,
          force: true, preserve_room: true, unmanaged_joined_at: input.args.joined_at });
      }
      case "keeper.assign": {
        const { room_id, alias, if_unassigned, inbox, move_fence } = input.args;
        const expected = if_unassigned || inbox !== undefined || move_fence !== undefined
          ? {
              ...(if_unassigned ? { unassigned: true } : {}),
              ...(inbox !== undefined ? { inbox } : {}),
              ...(move_fence !== undefined ? { move_fence } : {})
            }
          : undefined;
        const keeper = commands.setRoomKeeper(this.operator, { room_id, alias, ...(expected ? { expected } : {}) });
        return { room_id: input.args.room_id, alias: keeper?.alias ?? null };
      }
      case "goal.confirm":
        return { confirmed: commands.confirmGoals(this.operator, { room_id: input.args.room_id, goal_ids: [input.args.goal_id] }) };
      case "goal.close": {
        const goal = commands.closeGoal(this.operator, { ...input.args, operator: true });
        // Like the CLI, wake the keeper for the command's queued room event.
        await commands.flushWakes(input.args.room_id);
        return goal;
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    await Promise.all([...this.requests.values()].map(entry => entry.result));
    for (const roomId of this.rooms.keys()) this.leaveRoom(roomId);
    await this.shutdown.close();
    this.service?.close();
    this.requests.clear();
  }
}
