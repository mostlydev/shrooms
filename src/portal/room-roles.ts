import { ProtocolError } from "../errors.js";
import type { DerivedIdentity } from "../identity.js";
import { resolveGitRootsFromFilesystem } from "../path-resolution.js";
import { definitionMap, loadRoleDefinitions } from "../role-definitions.js";
import {
  BUNDLED_ROLE_DEFAULTS,
  ROLE_PALETTE,
  canonicalRoleDefaults,
  canonicalRoleHarness,
  canonicalRoleSubject,
  describeRole,
  effectiveRoles,
  normalizeRole,
  readUserRoleDefaults,
  renderRoleBlock,
  roleLabel,
  type RoleSubject,
  type RoomRoleAssignment
} from "../roles.js";
import type { TalkingStickCommands } from "../commands.js";
import type { TalkingStickService } from "../service.js";
import { HUMAN_CHAT_SESSION_KIND, type RoomMember } from "../types.js";

export interface PortalRolePaletteEntry {
  id: string;
  label: string;
  description: string;
  custom?: true;
}

export interface PortalMemberRoleState {
  /** Null means inherit (room default -> user default -> bundled -> none). Empty array means explicit No roles. */
  assigned: string[] | null;
  effective: string[];
  source: "agent" | "room" | "user" | "bundled" | "none";
  inherited: string[];
  inherited_source: "room" | "user" | "bundled" | "none";
  joined_at: string;
}

export interface PortalRoomRolesSnapshot {
  version: number;
  palette: PortalRolePaletteEntry[];
  room_defaults: Record<string, string[]>;
  user_defaults: Record<string, string[]>;
  bundled_defaults: Record<string, string[]>;
  members: Record<string, PortalMemberRoleState>;
}

export interface PortalRoomRoleChange {
  subject: RoleSubject;
  roles: string[] | null;
  expected_joined_at?: string;
}

export interface PortalRoomRolesBatchItem {
  room_id: string;
  expected_version: number;
  changes: PortalRoomRoleChange[];
}

export function buildPortalRoomRoles(
  service: TalkingStickService,
  roomId: string,
  roomPath: string,
  members: readonly RoomMember[],
  dataDir: string,
  preloadedUserDefaults?: Record<string, string[]>
): PortalRoomRolesSnapshot {
  const { version, assignments } = service.getRoomRoles({ room_id: roomId });
  const env = { ...process.env, TALKING_STICK_DATA_DIR: dataDir };
  const userDefaults = preloadedUserDefaults ?? readUserRoleDefaults({ env });
  const bundledDefaults = canonicalRoleDefaults(BUNDLED_ROLE_DEFAULTS);
  const loadedDefs = loadRoleDefinitions({
    contextPath: roomPath,
    env,
    gitRoots: resolveGitRootsFromFilesystem
  });
  const definitions = definitionMap(loadedDefs);

  const roomDefaults: Record<string, string[]> = {};
  const agentAssigned = new Map<string, string[]>();
  const extraRoles = new Set<string>();

  for (const def of loadedDefs) {
    if (!ROLE_PALETTE[def.name]) extraRoles.add(def.name);
  }
  for (const list of Object.values(userDefaults)) {
    for (const r of list) if (!ROLE_PALETTE[r]) extraRoles.add(r);
  }
  for (const entry of assignments) {
    const subject = canonicalRoleSubject(entry.subject);
    for (const r of entry.roles) if (!ROLE_PALETTE[r]) extraRoles.add(r);
    if (subject.startsWith("harness:")) {
      roomDefaults[canonicalRoleHarness(subject.slice("harness:".length))] = [...entry.roles];
    } else if (subject.startsWith("agent:")) {
      agentAssigned.set(subject.slice("agent:".length), [...entry.roles]);
    }
  }

  const palette: PortalRolePaletteEntry[] = [
    ...Object.keys(ROLE_PALETTE).map((id) => ({
      id,
      label: roleLabel(id),
      description: describeRole(id, definitions)
    })),
    ...[...extraRoles].sort().map((id) => ({
      id,
      label: roleLabel(id),
      description: describeRole(id, definitions),
      custom: true as const
    }))
  ];

  const nonAgentAssignments = assignments.filter((entry) => !entry.subject.startsWith("agent:"));
  const memberStates: Record<string, PortalMemberRoleState> = {};
  for (const member of members) {
    if (member.session_kind === HUMAN_CHAT_SESSION_KIND) continue;
    const eff = effectiveRoles(member.agent_id, assignments, userDefaults);
    const inh = effectiveRoles(member.agent_id, nonAgentAssignments, userDefaults);
    memberStates[member.agent_id] = {
      assigned: agentAssigned.has(member.agent_id) ? [...agentAssigned.get(member.agent_id)!] : null,
      effective: eff.roles,
      source: eff.source,
      inherited: inh.roles,
      inherited_source: inh.source === "agent" ? "none" : inh.source,
      joined_at: member.joined_at
    };
  }

  return {
    version,
    palette,
    room_defaults: roomDefaults,
    user_defaults: userDefaults,
    bundled_defaults: bundledDefaults,
    members: memberStates
  };
}

function validateRolesList(roles: string[] | null): string[] | null {
  if (roles === null) return null;
  if (!Array.isArray(roles) || roles.length > 24) {
    throw new ProtocolError("invalid_input", "Roles must be null or a list of up to 24 valid role names.");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of roles) {
    if (typeof raw !== "string") throw new ProtocolError("invalid_input", "Role names must be strings.");
    const normalized = normalizeRole(raw);
    if (!normalized || normalized !== raw) {
      throw new ProtocolError("invalid_input", `Invalid role ${JSON.stringify(raw)}: use lowercase letters, digits, and '-'.`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Operator-only room-scoped role apply for both inline per-member edits and
 * multi-room Settings grid batches. Never writes user-global roles.json.
 * Revalidates room open/unarchived state, roles_version, and exact live
 * membership (agent_id + joined_at) inside the SQLite write transaction.
 */
export async function applyPortalRoomRoles(
  commands: TalkingStickCommands,
  dataDir: string,
  operator: DerivedIdentity,
  rooms: readonly PortalRoomRolesBatchItem[],
  options: { deferWakes?: boolean } = {}
): Promise<{ rooms: Array<{ room_id: string; version: number; event_seq: number | null; recipients: string[] }> }> {
  if (!operator.agent_id.startsWith("human:")) {
    throw new ProtocolError("operator_only", "Only the operator can edit room roles from the portal.");
  }
  if (!Array.isArray(rooms) || rooms.length === 0 || rooms.length > 64) {
    throw new ProtocolError("invalid_input", "Specify at least one room to update.");
  }
  const seenRooms = new Set<string>();
  const env = { ...process.env, TALKING_STICK_DATA_DIR: dataDir };
  const defaults = readUserRoleDefaults({ env });
  const key = (agent: string, assignments: readonly RoomRoleAssignment[]) =>
    JSON.stringify(effectiveRoles(agent, assignments, defaults).roles);

  const batch = rooms.map((item) => {
    if (seenRooms.has(item.room_id)) {
      throw new ProtocolError("invalid_input", `Duplicate room_id ${item.room_id} in role batch.`);
    }
    seenRooms.add(item.room_id);
    if (!Number.isInteger(item.expected_version) || item.expected_version < 0) {
      throw new ProtocolError("invalid_input", "expected_version must be a non-negative integer.");
    }
    if (!Array.isArray(item.changes) || item.changes.length === 0 || item.changes.length > 64) {
      throw new ProtocolError("invalid_input", "Each room must include at least one role change.");
    }
    const seenSubjects = new Set<string>();
    const expectedMembers: Array<{ agent_id: string; joined_at: string }> = [];
    const normalizedChanges = item.changes.map((change: PortalRoomRoleChange) => {
      if (!/^(agent|harness):\S+$/.test(change.subject)) {
        throw new ProtocolError("invalid_input", `Invalid role subject ${change.subject}.`);
      }
      const subject = canonicalRoleSubject(change.subject);
      if (seenSubjects.has(subject)) {
        throw new ProtocolError("invalid_input", `Duplicate role subject ${subject} for room ${item.room_id}.`);
      }
      seenSubjects.add(subject);
      if (subject.startsWith("agent:")) {
        const agentId = subject.slice("agent:".length);
        if (!change.expected_joined_at || typeof change.expected_joined_at !== "string") {
          throw new ProtocolError("invalid_input", `expected_joined_at is required for ${subject}.`);
        }
        expectedMembers.push({ agent_id: agentId, joined_at: change.expected_joined_at });
      }
      return { subject, roles: validateRolesList(change.roles) };
    });

    const roomRead = commands.getRoomState({ room_id: item.room_id, read_only: true });
    const definitions = definitionMap(loadRoleDefinitions({ contextPath: roomRead.room.canonical_path, env }));

    return {
      room_id: item.room_id,
      expected_version: item.expected_version,
      require_open: true,
      expected_members: expectedMembers,
      changes: normalizedChanges,
      notify: ({ version, assignments, before }: { version: number; assignments: RoomRoleAssignment[]; before: RoomRoleAssignment[] }) => {
        const live = commands.getRoomState({ room_id: item.room_id, read_only: true }).members
          .filter((member) => member.session_kind !== HUMAN_CHAT_SESSION_KIND && member.process_liveness !== "gone" &&
            (member.status === "active" || member.process_liveness === "alive"))
          .map((member) => member.agent_id);
        const changed = live.filter((agent) => key(agent, before) !== key(agent, assignments));
        return {
          to_agent_ids: changed,
          body: `[roles v${version}] Your role in this room changed. It applies from your next turn; it never changes who holds the stick.\n` +
            renderRoleBlock({ self: null, agents: live, assignments, userDefaults: defaults, version, definitions }) +
            [...new Set(changed.flatMap((agent) => effectiveRoles(agent, assignments, defaults).roles))]
              .map((role) => `\n\n### ${role}\n${definitions.get(role) ?? role}`).join("")
        };
      }
    };
  });

  const results = commands.setRoomRolesBatch(operator, { rooms: batch });
  for (const res of results) {
    if (res.recipients.length > 0) {
      if (options.deferWakes) {
        void commands.flushWakes(res.room_id).catch(() => { /* wakes remain durable */ });
      } else {
        try { await commands.flushWakes(res.room_id); } catch { /* wakes remain durable */ }
      }
    }
  }
  return { rooms: results };
}
