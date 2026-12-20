import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireLaunchLock } from "../launch-record.js";
import { resolveDataDir } from "../config.js";
import { createSystemProcessInspector, getCurrentProcessStartedAt } from "../process-utils.js";
import { isPortalShutdownAttempt, isValidStopFence, type ParkReport, type RoomDownMember, type RoomDownProgress } from "../room-down.js";
import type { RoomSet } from "../room-sets.js";
import { readServerSnapshot } from "../server/snapshot.js";
import type { ProcessMetadata, PathRoom } from "../types.js";
import { sanitizeChatText } from "./chat-format.js";
import { deriveCliIdentity } from "./identity.js";
import { previewKickStop, stopRoomMember } from "./kick-stop.js";
import { printResult, shouldUseJson } from "./output.js";
import { getStringOption, getStringOptions, hasOption, parseWaitTimeout, requireStringOption, type ParsedCommand } from "./parser.js";
import { resolveCliTargetOrSet } from "./room-sets.js";
import type { Runtime } from "./runtime.js";

export const ROOM_DOWN_USAGE = "tt down [ROOM|SET] [--set SET] [--print] [--timeout D] [--cancel]";
export const PARK_USAGE = "tt park --attempt ID --git-state clean|dirty|unknown --unpushed REF|none [--status TEXT] [--next-action TEXT]";

function requireOptions(parsed: ParsedCommand, allowed: string[]): void {
  const common = ["in", "agent", "json", "text", "help"];
  for (const [key, value] of parsed.options) {
    if (!common.includes(key) && !allowed.includes(key)) throw new Error(`Unknown option --${key}.`);
    if (value === true && ["in", "agent", "timeout", "attempt", "status", "next-action", "git-state", "unpushed", "set"].includes(key)) {
      throw new Error(`--${key} needs a value.`);
    }
  }
}

function realDirectory(directory: string): string {
  try { return fs.realpathSync(directory); }
  catch { return path.resolve(directory); }
}

function unmatchedServerTargets(runtime: Pick<Runtime, "commands">, room: PathRoom, agents: string[], dataDir = resolveDataDir()): string[] {
  const snapshot = readServerSnapshot(dataDir);
  if (snapshot.kind === "none") return [];
  if (snapshot.kind !== "ready") return ["server:census-unavailable"];
  const directory = realDirectory(room.canonical_path);
  const attached = agents.map(agent => runtime.commands.kickTarget(room.room_id, agent));
  return snapshot.workers.flatMap(worker => {
    const generation = worker.generation;
    if (realDirectory(worker.cwd) !== directory || (!generation || generation.ended_at) && worker.desired !== "running") return [];
    const name = `${worker.worker_id}${generation ? `#${generation.generation}` : ""}`;
    const matched = generation && !generation.ended_at && attached.some(target =>
      target.managed?.address.endsWith(`#${worker.worker_id}@${generation.generation}`) &&
      target.member?.harness_pid === generation.pid &&
      target.member?.harness_process_started_at?.trim() === worker.generation_process_started_at?.trim() &&
      target.member?.harness_session_id === `harness:${generation.session_id}`);
    return matched ? [] : [`server:${name}`];
  });
}

function hasNoRecordedProcess(member: RoomDownMember): boolean {
  return member.stop_status === "manual" && !!member.identity &&
    !member.identity.pid && !member.identity.harness_pid && !member.server_address;
}

export function roomDownStatusLine(progress: RoomDownProgress | null): string | null {
  if (!progress || progress.phase === "cancelled" || progress.phase === "reopened") return null;
  const parked = progress.members.filter(member => member.park_status === "parked").length;
  const requested = progress.members.filter(member => member.park_status !== "not_joined").length;
  if (progress.phase === "down") {
    const stopped = progress.members.filter(member => member.stop_status === "stopped").length;
    const noProcess = progress.members.filter(hasNoRecordedProcess).length;
    const unconfirmed = progress.members.length - stopped - noProcess;
    return ["Down", requested ? `${parked}/${requested} parked` : null, `${stopped} stopped`,
      noProcess ? `${noProcess} without a recorded process` : null,
      unconfirmed ? `${unconfirmed} stops unconfirmed` : null].filter(Boolean).join(" · ");
  }
  return `${progress.phase === "closing" ? "Closing" : "Stopping"} · ${parked}/${requested} parked`;
}

export function formatRoomDown(progress: RoomDownProgress, label: (id: string) => string = id => id): string[] {
  const heading = roomDownStatusLine(progress) ?? (progress.phase === "cancelled" ? "Shutdown cancelled" : "Room reopened");
  return [heading, ...(progress.owner_at_stop ? [`  Stick held by ${sanitizeChatText(label(progress.owner_at_stop))} when stopping began`] : []), ...progress.members.map(member => {
    const park = member.park_status === "timed_out" ? "never parked" : member.park_status.replaceAll("_", " ");
    const report = member.report;
    const git = report ? [`Git ${report.git_state}`, ...report.unpushed.map(ref => `unpushed ${ref}`),
      ...(report.status ? [report.status] : []), ...(report.next_action ? [`Next action · ${report.next_action}`] : [])] : [];
    const stop = hasNoRecordedProcess(member) ? ["no process recorded"] : member.stop_status === "pending" ? [] : [`${member.stop_status}${member.stop_detail ? ` · ${member.stop_detail}` : ""}`];
    return `  ${sanitizeChatText(label(member.agent_id))} · ${sanitizeChatText([park, ...git, ...stop].join(" · "))}`;
  }), ...(progress.missing_stories.length ? [`  Missing handoff stories from ${sanitizeChatText(progress.missing_stories.join(", "))}`] : [])];
}

function stopOwnerAlive(owner: string, inspector: ReturnType<typeof createSystemProcessInspector>): boolean {
  const separator = owner.indexOf(":");
  const pid = Number(owner.slice(0, separator));
  const start = owner.slice(separator + 1);
  if (!Number.isSafeInteger(pid) || pid < 1 || !start) return false;
  const current = inspector.inspect(pid);
  if (current === null) return false;
  if (current?.startTime) return current.startTime.trim() === start;
  // Some platforms cannot inspect the start time from this process. Treat only
  // a confirmed missing PID as dead, so an uncertain stop is never replayed.
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export async function finishRoomDown(runtime: Pick<Runtime, "commands">, room: PathRoom, actor: string,
  initial: RoomDownProgress, onProgress?: (progress: RoomDownProgress) => void, processMetadata?: ProcessMetadata,
  portal?: { dataDir: string; signal: AbortSignal }
): Promise<RoomDownProgress> {
  const inspector = createSystemProcessInspector({ cacheTtlMs: 0 });
  const owner = `${process.pid}:${getCurrentProcessStartedAt().trim()}`;
  const attempt = initial.attempt_id;
  const fencedAttempt = isPortalShutdownAttempt(attempt);
  let progress = initial;
  let lastStatus: string | null = null;
  while (progress.phase === "closing" || progress.phase === "stopping") {
    if (portal?.signal.aborted) return progress;
    const status = roomDownStatusLine(progress);
    if (status !== lastStatus) onProgress?.(progress);
    lastStatus = status;
    if (progress.phase === "closing") {
      const targets = progress.members.filter(member => member.identity).map(member => member.agent_id);
      const ready = progress.members.every(member => member.park_status !== "requested") || Date.now() >= Date.parse(progress.deadline_at);
      const unmatched = ready ? unmatchedServerTargets(runtime, room, targets, portal?.dataDir) : [];
      progress = runtime.commands.prepareRoomDownStops(room.room_id, actor, attempt, unmatched, processMetadata);
    } else {
      for (const member of progress.members.filter(member => member.stop_status === "pending")) {
        if (portal?.signal.aborted) return progress;
        const target = member.agent_id;
        const record = (result: Awaited<ReturnType<typeof stopRoomMember>>, claimedBy: string) =>
          runtime.commands.recordRoomDownStop(room.room_id, actor, attempt, target, claimedBy, result.status, result.detail, processMetadata);
        if (member.stop_owner) {
          if (!stopOwnerAlive(member.stop_owner, inspector)) {
            record({ status: "unverified", detail: "The previous stop was interrupted. Verify the process before stopping it manually." }, member.stop_owner);
          }
          continue;
        }
        if (!runtime.commands.claimRoomDownStop(room.room_id, actor, attempt, target, owner, processMetadata)) continue;
        try {
          const persistedFence = member.identity?.stop_fence;
          const validFence = isValidStopFence(persistedFence);
          if (!member.identity) {
            record({ status: "unverified", detail: "No verified room membership for this server target. Check its status manually." }, owner);
          } else if (fencedAttempt && !validFence) {
            record({ status: "unverified", detail: "Persisted portal stop proof is missing or invalid. Check this process manually." }, owner);
          } else {
            record(await stopRoomMember(runtime, room.room_id, target, actor,
              member.identity, member.server_address, attempt, portal?.dataDir, validFence ? persistedFence : undefined), owner);
          }
        } catch {
          record({ status: "unverified", detail: "The stop could not be confirmed. Check the process before retrying." }, owner);
        }
      }
      progress = runtime.commands.finishRoomDown(room.room_id, actor, attempt, processMetadata);
    }
    if (progress.phase === "closing" || progress.phase === "stopping") {
      try { await sleep(100, undefined, portal ? { signal: portal.signal } : undefined); }
      catch { if (portal?.signal.aborted) return progress; }
    }
  }
  return progress;
}

interface SetDownRoomOutcome {
  canonical_path: string;
  room_id: string | null;
  status: "down" | "already_down" | "not_open" | "cancelled" | "reopened" | "skipped" | "failed" | "would_down";
  attempt_id?: string;
  progress?: RoomDownProgress;
  stops?: ReturnType<typeof previewKickStop>[];
  unmatched_workers?: string[];
  detail?: string;
  error?: string;
}

async function handleSetDown(runtime: Runtime, parsed: ParsedCommand, set: RoomSet): Promise<void> {
  const caller = deriveCliIdentity(parsed);
  const actor = caller.agent_id;
  const timeout = parseWaitTimeout(parsed) ?? 600_000;
  const preview = hasOption(parsed, "print");
  const cancel = hasOption(parsed, "cancel");

  const openRooms = () => runtime.commands.listRooms({ read_only: preview }).rooms.filter(room => room.state !== "closed");
  const findMemberRoom = (member: RoomSet["members"][number], rooms: PathRoom[]): PathRoom | undefined =>
    (member.room_id ? rooms.find(room => room.room_id === member.room_id) : undefined)
    ?? rooms.find(room => room.canonical_path === member.canonical_path);

  if (preview) {
    const rooms = openRooms();
    const outcomes: SetDownRoomOutcome[] = set.members.map(member => {
      const room = findMemberRoom(member, rooms);
      if (!room) return { canonical_path: member.canonical_path, room_id: null, status: "not_open" };
      const active = runtime.commands.getRoomDown(room.room_id);
      if (active?.phase === "down") {
        return { canonical_path: member.canonical_path, room_id: room.room_id, status: "already_down", attempt_id: active.attempt_id, progress: active };
      }
      const members = runtime.commands.getRoomState({ room_id: room.room_id, read_only: true }).members
        .filter(m => m.session_kind !== "human_chat" && m.agent_id !== actor && (m.status === "active" || m.process_liveness === "alive"));
      const workers = unmatchedServerTargets(runtime, room, members.map(m => m.agent_id));
      const stops = members.map(m => previewKickStop(runtime, room.room_id, m.agent_id, actor));
      return { canonical_path: member.canonical_path, room_id: room.room_id, status: "would_down", stops, unmatched_workers: workers };
    });
    printResult(parsed, { set: set.name, status: "preview", timeout_ms: timeout, rooms: outcomes }, () => [
      `Shutdown preview for set "${sanitizeChatText(set.name)}" (${set.members.length} ${set.members.length === 1 ? "room" : "rooms"})`,
      `Wait up to ${timeout / 1000}s for members to park.`,
      ...outcomes.flatMap(outcome => {
        if (outcome.status === "not_open") return [`  ${sanitizeChatText(outcome.canonical_path)} · not open`];
        if (outcome.status === "already_down") return [`  ${sanitizeChatText(outcome.canonical_path)} · already down`];
        return [
          `  ${sanitizeChatText(outcome.canonical_path)} · would shut down`,
          ...(outcome.stops ?? []).map(stop => `    ${sanitizeChatText(stop.target)} · ${sanitizeChatText(stop.description)}`),
          ...(outcome.unmatched_workers ?? []).map(worker => `    ${sanitizeChatText(worker)} · verify manually`)
        ];
      })
    ].join("\n"));
    return;
  }

  if (cancel) {
    const rooms = openRooms();
    const outcomes: SetDownRoomOutcome[] = set.members.map(member => {
      const room = findMemberRoom(member, rooms);
      if (!room) return { canonical_path: member.canonical_path, room_id: null, status: "not_open" };
      const current = runtime.commands.getRoomDown(room.room_id);
      if (!current || current.phase !== "closing") {
        return {
          canonical_path: member.canonical_path,
          room_id: room.room_id,
          status: "skipped",
          detail: current ? `shutdown phase is ${current.phase}` : "no active shutdown"
        };
      }
      try {
        const progress = runtime.commands.cancelRoomDown(room.room_id, actor, caller.process_metadata);
        return { canonical_path: member.canonical_path, room_id: room.room_id, status: "cancelled", attempt_id: progress.attempt_id, progress };
      } catch (error) {
        return {
          canonical_path: member.canonical_path,
          room_id: room.room_id,
          status: "failed",
          error: error instanceof Error ? error.message : String(error)
        };
      }
    });
    const anyFailed = outcomes.some(outcome => outcome.status === "failed");
    printResult(parsed, { set: set.name, status: anyFailed ? "partial" : "cancelled", rooms: outcomes }, () => [
      `Cancel shutdown for set "${sanitizeChatText(set.name)}"`,
      ...outcomes.map(outcome => `  ${sanitizeChatText(outcome.canonical_path)} · ${outcome.status}${outcome.detail ? ` (${sanitizeChatText(outcome.detail)})` : ""}${outcome.error ? ` — ${sanitizeChatText(outcome.error)}` : ""}`)
    ].join("\n"));
    if (anyFailed) process.exitCode = 1;
    return;
  }

  const rooms = openRooms();
  const outcomes: Array<SetDownRoomOutcome | null> = set.members.map(() => null);
  const started: Array<{ index: number; room: PathRoom; initial: RoomDownProgress }> = [];

  for (let index = 0; index < set.members.length; index++) {
    const member = set.members[index];
    const room = findMemberRoom(member, rooms);
    if (!room) {
      outcomes[index] = { canonical_path: member.canonical_path, room_id: null, status: "not_open" };
      continue;
    }
    const existing = runtime.commands.getRoomDown(room.room_id);
    if (existing?.phase === "down") {
      outcomes[index] = {
        canonical_path: member.canonical_path,
        room_id: room.room_id,
        status: "already_down",
        attempt_id: existing.attempt_id,
        progress: existing
      };
      continue;
    }
    try {
      const unlock = acquireLaunchLock(resolveDataDir(), room.canonical_path);
      let initial: RoomDownProgress;
      try {
        initial = runtime.commands.startRoomDown({
          room_id: room.room_id,
          agent_id: actor,
          process_metadata: caller.process_metadata,
          timeout_ms: timeout
        });
      } finally {
        unlock();
      }
      await runtime.commands.flushWakes(room.room_id);
      started.push({ index, room, initial });
    } catch (error) {
      outcomes[index] = {
        canonical_path: member.canonical_path,
        room_id: room.room_id,
        status: "failed",
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  await Promise.all(started.map(async ({ index, room, initial }) => {
    try {
      const final = await finishRoomDown(runtime, room, actor, initial, undefined, caller.process_metadata);
      outcomes[index] = {
        canonical_path: set.members[index].canonical_path,
        room_id: room.room_id,
        status: final.phase === "down" ? "down" : final.phase === "cancelled" ? "cancelled" : "reopened",
        attempt_id: final.attempt_id,
        progress: final
      };
    } catch (error) {
      outcomes[index] = {
        canonical_path: set.members[index].canonical_path,
        room_id: room.room_id,
        status: "failed",
        attempt_id: initial.attempt_id,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  const finalOutcomes = outcomes.map((outcome, index) => outcome ?? {
    canonical_path: set.members[index].canonical_path,
    room_id: null,
    status: "failed" as const,
    error: "Shutdown did not complete."
  });
  const anyIncomplete = finalOutcomes.some(outcome =>
    outcome.status !== "down" && outcome.status !== "already_down" && outcome.status !== "not_open"
  );
  const status = anyIncomplete ? "partial" : "down";
  printResult(parsed, { set: set.name, status, rooms: finalOutcomes }, () => [
    `Shutdown set "${sanitizeChatText(set.name)}" — ${status}`,
    ...finalOutcomes.flatMap(outcome => {
      if (outcome.status === "not_open") return [`  ${sanitizeChatText(outcome.canonical_path)} · not open`];
      if (outcome.status === "already_down") return [`  ${sanitizeChatText(outcome.canonical_path)} · already down (skipped)`];
      if (outcome.status === "failed") return [`  ${sanitizeChatText(outcome.canonical_path)} · failed — ${sanitizeChatText(outcome.error ?? "unknown error")}`];
      const summary = outcome.progress ? roomDownStatusLine(outcome.progress) ?? outcome.status : outcome.status;
      return [`  ${sanitizeChatText(outcome.canonical_path)} · ${sanitizeChatText(summary)}`];
    })
  ].join("\n"));
  if (anyIncomplete) process.exitCode = 1;
}

export async function handleRoomDown(runtime: Runtime, parsed: ParsedCommand, resolveRoom: () => PathRoom): Promise<void> {
  if (parsed.positionals.length > 2) throw new Error(ROOM_DOWN_USAGE);
  requireOptions(parsed, ["print", "cancel", "timeout", "set"]);
  if (hasOption(parsed, "cancel") && (hasOption(parsed, "print") || hasOption(parsed, "timeout"))) throw new Error(ROOM_DOWN_USAGE);

  const preview = hasOption(parsed, "print");
  const targetArg = parsed.positionals[1];
  let room: PathRoom;

  if (hasOption(parsed, "set")) {
    if (targetArg !== undefined || hasOption(parsed, "in")) {
      throw new Error("Use --set <name> alone to target a saved set.");
    }
    const resolved = resolveCliTargetOrSet(runtime, requireStringOption(parsed, "set"), {
      forceSet: true,
      readOnly: preview
    });
    if (resolved.kind !== "set") throw new Error(ROOM_DOWN_USAGE);
    await handleSetDown(runtime, parsed, resolved.set);
    return;
  }

  if (targetArg !== undefined && !hasOption(parsed, "in")) {
    const resolved = resolveCliTargetOrSet(runtime, targetArg, {
      includeRoomSelectors: true,
      readOnly: preview
    });
    if (resolved.kind === "set") {
      await handleSetDown(runtime, parsed, resolved.set);
      return;
    }
    if (resolved.kind === "room") {
      room = resolved.room;
    } else {
      const covered = runtime.commands.listRooms({ context_path: resolved.path, read_only: preview }).rooms
        .find(candidate => candidate.state !== "closed");
      if (!covered) throw new Error(`No open room covers ${resolved.path}. Run \`tt room list --all\` to see rooms.`);
      room = covered;
    }
  } else {
    room = resolveRoom();
  }

  const caller = deriveCliIdentity(parsed);
  const actor = caller.agent_id;
  const timeout = parseWaitTimeout(parsed) ?? 600_000;
  if (preview) {
    const active = runtime.commands.getRoomDown(room.room_id);
    const members = runtime.commands.getRoomState({ room_id: room.room_id, read_only: true }).members
      .filter(member => member.session_kind !== "human_chat" && member.agent_id !== actor &&
        (member.status === "active" || member.process_liveness === "alive"));
    const workers = unmatchedServerTargets(runtime, room, members.map(member => member.agent_id));
    const stops = members.map(member => previewKickStop(runtime, room.room_id, member.agent_id, actor));
    printResult(parsed, { room_id: room.room_id, timeout_ms: timeout, active, stops, unmatched_workers: workers },
      () => [`Shutdown preview for ${sanitizeChatText(room.canonical_path)}`, `Wait up to ${timeout / 1000}s for members to park.`,
        ...stops.map(stop => `  ${sanitizeChatText(stop.target)} · ${sanitizeChatText(stop.description)}`),
        ...workers.map(worker => `  ${sanitizeChatText(worker)} · verify manually`)].join("\n"));
    return;
  }
  if (hasOption(parsed, "cancel")) {
    const progress = runtime.commands.cancelRoomDown(room.room_id, actor, caller.process_metadata);
    printResult(parsed, progress, () => formatRoomDown(progress).join("\n"));
    return;
  }
  const unlock = acquireLaunchLock(resolveDataDir(), room.canonical_path);
  let initial: RoomDownProgress;
  try {
    initial = runtime.commands.startRoomDown({ room_id: room.room_id, agent_id: actor, process_metadata: caller.process_metadata, timeout_ms: timeout });
  } finally {
    unlock();
  }
  await runtime.commands.flushWakes(room.room_id);
  const final = await finishRoomDown(runtime, room, actor, initial, shouldUseJson(parsed) ? undefined
    : progress => process.stderr.write(`${roomDownStatusLine(progress)}\n`), caller.process_metadata);
  printResult(parsed, final, () => formatRoomDown(final).join("\n"));
}

export function handlePark(runtime: Runtime, parsed: ParsedCommand, resolveRoom: () => PathRoom): void {
  if (parsed.positionals.length) throw new Error(PARK_USAGE);
  requireOptions(parsed, ["attempt", "status", "next-action", "git-state", "unpushed"]);
  const gitState = requireStringOption(parsed, "git-state");
  if (gitState !== "clean" && gitState !== "dirty" && gitState !== "unknown") throw new Error(PARK_USAGE);
  const room = resolveRoom();
  const refs = getStringOptions(parsed, "unpushed");
  if (!refs.length || (refs.length > 1 && refs.includes("none"))) throw new Error(PARK_USAGE);
  const report: ParkReport = { git_state: gitState, status: getStringOption(parsed, "status"),
    next_action: getStringOption(parsed, "next-action"), unpushed: refs[0] === "none" ? [] : refs };
  const result = runtime.commands.parkRoomDown({ room_id: room.room_id, attempt_id: requireStringOption(parsed, "attempt"),
    agent_id: deriveCliIdentity(parsed).agent_id, report });
  printResult(parsed, result, () => "Park report saved.");
}
