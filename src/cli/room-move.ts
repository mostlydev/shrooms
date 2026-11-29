import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { resolveDataDir } from "../config.js";
import { ProtocolError } from "../errors.js";
import {
  renderFolderTrustPreviewLines,
  renderFolderTrustSummaryLines,
  type FolderTrustEntry
} from "../folder-trust.js";
import { acquireLaunchLock, readLaunchRecord } from "../launch-record.js";
import { openPaneSession } from "../pane-backend.js";
import { ROOM_DECLARATION_FILE, readDeclaration, resolveContextPath } from "../path-resolution.js";
import type { RoomDownProgress } from "../room-down.js";
import type { RoomMove, RoomMovePlan } from "../room-move.js";
import { isPathOnlyArg, ROOM_SET_NAME_PATTERN } from "../room-sets.js";
import { serverPaths, systemProcessLiveness, TICK_INTERVAL_MS } from "../server/run.js";
import { STOP_GRACE_MS } from "../server/daemon.js";
import { inspectServerState } from "../server/root.js";
import { readServerSnapshot } from "../server/snapshot.js";
import { ServerStore, type WorkerRow } from "../server/state.js";
import type { WorkerSpec } from "../server/adapter.js";
import { openSqlite } from "../sqlite.js";
import { HUMAN_CHAT_SESSION_KIND, type PathRoom } from "../types.js";
import { LAUNCH_AGENTS, type WorkspaceLaunchPlan } from "../workspace-launch.js";
import type { WorkspaceLaunchResult } from "../workspace-launch-run.js";
import { sanitizeChatText } from "./chat-format.js";
import { deriveCliIdentity } from "./identity.js";
import { printResult } from "./output.js";
import { getStringOption, hasOption, parseCommand, parseWaitTimeout, type ParsedCommand } from "./parser.js";
import { finishRoomDown, roomDownStatusLine } from "./room-down.js";
import type { Runtime } from "./runtime.js";
import { handleUpCommand } from "./up.js";
import { headlessPrefix } from "./up-headless.js";

export const ROOM_MOVE_USAGE = "tt move <new-path> [--print] [--timeout D]";

function git(directory: string, args: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return execFileSync("git", ["-C", directory, ...args], {
      env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch { return null; }
}

function realDirectory(directory: string): string {
  try { return fs.realpathSync(directory); }
  catch { return path.resolve(directory); }
}

function checkCheckout(source: string, destination: string): string[] {
  const oldContext = resolveContextPath(source);
  const newContext = resolveContextPath(destination);
  if (!oldContext.checkout_root || !newContext.checkout_root) {
    throw new Error("Both source and destination need to be Git checkouts.");
  }
  if (oldContext.workspace_root === newContext.workspace_root ||
      path.relative(oldContext.checkout_root, source) !== path.relative(newContext.checkout_root, destination)) {
    throw new Error("Choose a separate checkout at the same room path within the repository.");
  }
  const oldHead = git(source, ["rev-parse", "HEAD"]);
  const objects = git(source, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  if (!oldHead || !objects || !git(destination, ["merge-base", oldHead, "HEAD"], {
    ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.includes(path.delimiter) ? JSON.stringify(objects) : objects
  })) {
    throw new Error("The destination does not share Git history with the source.");
  }
  const origin = (directory: string) => git(directory, ["remote", "get-url", "origin"]);
  const warnings = origin(source) === origin(destination) ? [] : ["The checkouts have different origins."];
  const relative = path.relative(oldContext.checkout_root, path.join(source, ROOM_DECLARATION_FILE));
  if (!git(oldContext.checkout_root, ["ls-files", "--", relative])) {
    warnings.push("The source declaration is untracked. The move will copy it.");
  }
  return warnings;
}

function checkDeclaration(source: string, destination: string, copy = false): void {
  const original = path.join(source, ROOM_DECLARATION_FILE);
  const target = path.join(destination, ROOM_DECLARATION_FILE);
  for (const file of [original, target]) {
    if ([path.dirname(file), file].some(item => fs.lstatSync(item, { throwIfNoEntry: false })?.isSymbolicLink())) {
      throw new Error(`Move requires the room declaration to be local to its checkout: ${file}.`);
    }
  }
  const sourceInfo = fs.existsSync(original) ? readDeclaration(original) : null;
  const targetInfo = fs.existsSync(target) ? readDeclaration(target) : null;
  if (sourceInfo?.problem) throw new Error(sourceInfo.problem);
  if (targetInfo && (targetInfo.problem || !sourceInfo?.id || sourceInfo.id !== targetInfo.id)) {
    throw new Error(`The destination declaration at ${target} has a different room ID. Choose a matching destination.`);
  }
  if (copy && !targetInfo) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      fs.copyFileSync(original, temporary, fs.constants.COPYFILE_EXCL);
      fs.linkSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}

type WorkerRecord = Pick<WorkerRow, "worker_id" | "spec_json" | "created_at">;

function workerSpecHash(spec: string): string {
  return createHash("sha256").update(spec).digest("hex");
}

function readHeadlessRecords(dataDir: string): Map<string, WorkerRecord> {
  const state = inspectServerState(dataDir);
  if (state.kind === "legacy" || state.kind === "migrating") {
    throw new Error("Move the existing server state with tt server migrate before moving the room.");
  }
  if (state.kind !== "ready") return new Map();
  const db = openSqlite(serverPaths(state.root.dir).database, { readonly: true, timeout: 1000 });
  try {
    return new Map(db.prepare<[], WorkerRecord>("SELECT worker_id, spec_json, created_at FROM workers")
      .all().map(row => [row.worker_id, row]));
  } finally { db.close(); }
}

function makePlan(runtime: Runtime, source: PathRoom, destination: string, dataDir: string): RoomMovePlan {
  const snapshot = readServerSnapshot(dataDir);
  if (snapshot.kind !== "none" && snapshot.kind !== "ready") throw new Error("Cannot read the server roster.");
  const recorded = readLaunchRecord(dataDir, source.canonical_path);
  const state = runtime.commands.getRoomState({ room_id: source.room_id, read_only: true });
  const relevant = state.members.filter(m => m.session_kind !== HUMAN_CHAT_SESSION_KIND &&
    (m.status === "active" || m.process_liveness === "alive"));
  const ended = runtime.commands.getRoomDown(source.room_id);
  const members = new Set(relevant.map(member => member.agent_id));
  for (const member of ended?.members ?? []) members.add(member.agent_id);
  const panes = LAUNCH_AGENTS.filter(agent => {
    const entry = recorded?.agents[agent];
    return Boolean(entry?.state === "confirmed" && entry.member_id && members.has(entry.member_id));
  });
  const records = readHeadlessRecords(dataDir);
  const sourceWorkers = (snapshot.kind === "ready" ? snapshot.workers : []).filter(worker =>
    realDirectory(worker.cwd) === source.canonical_path && (worker.desired === "running" || worker.stop_reason === "room_down"));
  const verifiedMembers = new Set(panes.map(agent => recorded!.agents[agent].member_id));
  for (const member of relevant) {
    const managed = runtime.commands.kickTarget(source.room_id, member.agent_id).managed;
    if (sourceWorkers.some(worker => worker.generation &&
      managed?.address.endsWith(`#${worker.worker_id}@${worker.generation.generation}`))) {
      verifiedMembers.add(member.agent_id);
    }
  }
  const unknown = relevant.filter(member => member.harness_name && !verifiedMembers.has(member.agent_id));
  if (unknown.length) {
    throw new Error(`Cannot restore the launch mode for ${unknown.map(member => member.agent_id).join(", ")}. Stop those sessions before moving the room.`);
  }
  const workers = sourceWorkers.map(worker => {
    const record = records.get(worker.worker_id);
    if (!record) throw new Error(`Cannot read the saved launch settings for ${worker.worker_id}.`);
    const original = JSON.parse(record.spec_json) as WorkerSpec;
    if (realDirectory(original.cwd) !== source.canonical_path || original.harness !== worker.harness) {
      throw new Error(`Source worker ${worker.worker_id} changed while planning the move.`);
    }
    const { resume_session_id: _session, server_env: _transport, state_dir: _state, ...settings } = original;
    const spec: WorkerSpec = { ...settings, worker_id: `${headlessPrefix(path.basename(destination))}-${worker.harness === "antigravity" ? "agy" : worker.harness}`,
      cwd: destination, env: settings.env.filter(ref => ref.name !== "TT_ROOM") };
    if (panes.includes(spec.harness)) throw new Error(`Both pane and headless launch records exist for ${spec.harness}.`);
    return { source_id: worker.worker_id, spec, ...(spec.worker_id === worker.worker_id
      ? { source_record: { created_at: record.created_at, spec_hash: workerSpecHash(record.spec_json) } } : {}) };
  });
  if (new Set(workers.map(worker => worker.spec.worker_id)).size !== workers.length) {
    throw new Error("Several source workers would use the same destination worker name.");
  }
  return { panes, workers };
}

function checkLaunch(plan: RoomMovePlan, destination: string, dataDir: string, moving: boolean): void {
  if (plan.panes.length && !openPaneSession(process.env).context) {
    throw new Error("This room uses panes. Run rooms move from a Herdr or tmux pane.");
  }
  if (!plan.workers.length) return;
  const snapshot = readServerSnapshot(dataDir);
  if (snapshot.kind !== "ready" || snapshot.daemon !== "running") {
    throw new Error("The source uses headless workers. Start the server before moving the room.");
  }
  const records = readHeadlessRecords(dataDir);
  for (const target of plan.workers) {
    if (target.source_record && !records.has(target.source_id)) {
      throw new Error(`The source worker ${target.source_id} was removed during the move.`);
    }
  }
  for (const worker of snapshot.workers) {
    const target = plan.workers.find(item => item.spec.worker_id === worker.worker_id);
    const record = records.get(worker.worker_id);
    if (target?.source_record) {
      if (record?.created_at === target.source_record.created_at &&
          (workerSpecHash(record.spec_json) === target.source_record.spec_hash ||
           (moving && isDeepStrictEqual(target.spec, JSON.parse(record.spec_json))))) continue;
    } else if (target && moving && record && isDeepStrictEqual(target.spec, JSON.parse(record.spec_json))) continue;
    if (target || realDirectory(worker.cwd) === destination) {
      throw new Error(`The destination conflicts with existing worker ${worker.worker_id}.`);
    }
  }
}

async function verifySourceStopped(source: PathRoom, result: RoomDownProgress, plan: RoomMovePlan, dataDir: string,
  onWait: () => void): Promise<void> {
  const liveness = systemProcessLiveness();
  const deadline = Date.now() + TICK_INTERVAL_MS + STOP_GRACE_MS + 5000;
  let announced = false;
  for (;;) {
    let waitingForServer = false;
    const unresolved = result.members.flatMap(member => {
      if (member.stop_status === "stopped" || member.agent_id.startsWith("human:")) return [];
      const proof = member.identity;
      const harness = Boolean(proof?.harness_session_id);
      const host = harness ? proof?.harness_host_id : proof?.host_id;
      const pid = harness ? proof?.harness_pid : proof?.pid;
      const started = harness ? proof?.harness_process_started_at : proof?.process_started_at;
      if (host === os.hostname() && pid && started && liveness(pid, started) === "gone") return [];
      // An unjoined target can be checked from the current server census below.
      return member.park_status === "not_joined" && member.agent_id.startsWith("server:")
        && member.agent_id !== "server:census-unavailable" ? [] : [member.agent_id];
    });
    const snapshot = readServerSnapshot(dataDir);
    if (snapshot.kind === "ready") {
      for (const worker of snapshot.workers) {
        const generation = worker.generation;
        const ownsSource = realDirectory(worker.cwd) === source.canonical_path ||
          plan.workers.some(item => item.source_id === worker.worker_id);
        if (ownsSource && (worker.desired === "running" || (generation && !generation.ended_at) ||
            (generation?.pid && worker.generation_process_started_at &&
              liveness(generation.pid, worker.generation_process_started_at) !== "gone"))) {
          unresolved.push(worker.worker_id);
          if (worker.desired === "stopped") waitingForServer = true;
        }
      }
    } else if (snapshot.kind !== "none" || plan.workers.length) {
      unresolved.push("server census");
    }
    if (!unresolved.length) return;
    if (!waitingForServer || Date.now() >= deadline) {
      throw new Error(`The source is down, but these stops are still unverified: ${[...new Set(unresolved)].join(", ")}. Confirm those processes exited, then run the same move again.`);
    }
    if (!announced) { onWait(); announced = true; }
    await sleep(250);
  }
}

function queueHeadless(move: RoomMove, dataDir: string, actor: string): void {
  if (!move.plan.workers.length) return;
  const state = inspectServerState(dataDir);
  if (state.kind !== "ready") throw new Error("The server roster is unavailable.");
  const unlock = acquireLaunchLock(dataDir, move.destination_path);
  try {
    const store = new ServerStore(serverPaths(state.root.dir).database);
    try {
      store.transaction(() => {
        checkLaunch(move.plan, move.destination_path, dataDir, true);
        const at = new Date().toISOString();
        for (const { spec, source_record } of move.plan.workers) {
          const existing = store.worker(spec.worker_id);
          if (source_record) {
            if (existing?.created_at !== source_record.created_at) {
              throw new Error(`The source worker ${spec.worker_id} was replaced or removed during the move.`);
            }
            if (isDeepStrictEqual(spec, JSON.parse(existing.spec_json))) continue;
            const generation = store.latestGeneration(spec.worker_id);
            const lingeringProcess = generation?.pid && (!generation.process_started_at ||
              systemProcessLiveness()(generation.pid, generation.process_started_at) !== "gone");
            if (lingeringProcess || workerSpecHash(existing.spec_json) !== source_record.spec_hash ||
                !store.relocateStoppedWorker(spec, existing, actor, at)) {
              throw new Error(`Source worker ${spec.worker_id} changed or has not stopped. Check it before retrying the move.`);
            }
          } else if (!existing) {
            store.addWorker(spec, actor, at);
          } else if (!isDeepStrictEqual(spec, JSON.parse(existing.spec_json))) {
            throw new Error(`Worker ${spec.worker_id} changed since the move was planned.`);
          }
        }
      });
    } finally { store.close(); }
  } finally { unlock(); }
}

function paneLaunchEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.TT_ROOM;
  return env;
}

async function preflightPanes(runtime: Runtime, plan: RoomMovePlan, destination: string, actor: string, destinationId?: string | null): Promise<FolderTrustEntry[]> {
  if (!plan.panes.length) return [];
  let preview: WorkspaceLaunchPlan | undefined;
  const parsed = parseCommand(["up", "--path", destination, "--agents", plan.panes.join(","), "--agent", actor,
    "--new-tab", "--print", ...(destinationId ? ["--in", destinationId] : [])]);
  await handleUpCommand(runtime, parsed, { env: paneLaunchEnv(), stdinIsTTY: false, recoverStaleLaunches: false, onPreview: value => { preview = value; } });
  if (!preview || preview.status !== "ready") {
    const failures = preview?.checks.filter(check => check.status === "failed").map(check => check.detail).join(" ");
    throw new Error(`The destination pane launch is unavailable. ${failures ?? ""}`.trim());
  }
  return preview.folder_trust ?? [];
}

async function openPanes(runtime: Runtime, move: RoomMove, actor: string, timeout: number | undefined): Promise<FolderTrustEntry[]> {
  if (!move.plan.panes.length) return [];
  let result: WorkspaceLaunchResult | undefined;
  const parsed = parseCommand(["up", "--path", move.destination_path, "--in", move.destination_room_id!,
    "--agents", move.plan.panes.join(","), "--agent", actor, "--new-tab",
    ...(timeout === undefined ? [] : ["--timeout", `${timeout}ms`])]);
  await handleUpCommand(runtime, parsed, { env: paneLaunchEnv(), stdinIsTTY: false, recoverStaleLaunches: false, onResult: value => { result = value; } });
  const folderTrust = result?.folder_trust ?? [];
  if (!result || (result.status !== "launched" && result.status !== "nothing_to_do")) {
    const trustLines = renderFolderTrustSummaryLines(folderTrust);
    const joins = (result?.agents ?? []).flatMap(({ agent, join_timed_out, pane_id }) => {
      if (!join_timed_out || !pane_id) return [];
      const trustEntry = folderTrust.find((entry) => entry.agent === agent);
      const trustApplied = trustEntry?.status === "marked" || trustEntry?.status === "already_trusted";
      const trust = agent === "opencode" || trustApplied
        ? ""
        : " A first-time folder trust prompt is a likely cause.";
      return [`${agent} in pane ${sanitizeChatText(pane_id)} did not enroll within the join window.${trust}`];
    });
    throw new Error(["The destination launch is incomplete.", ...trustLines, ...joins, ...(result?.next_steps ?? []),
      "Run the same move again after resolving the launch."].join("\n"));
  }
  return folderTrust;
}

async function waitForHeadless(runtime: Runtime, move: RoomMove, dataDir: string, timeout: number): Promise<void> {
  if (!move.plan.workers.length) return;
  const deadline = Date.now() + timeout;
  const liveness = systemProcessLiveness();
  for (;;) {
    const state = readServerSnapshot(dataDir);
    if (state.kind !== "ready") throw new Error("The destination starts are queued, but the server is unavailable.");
    const targets = runtime.commands.getRoomState({ room_id: move.destination_room_id!, read_only: true }).members
      .map(member => runtime.commands.kickTarget(move.destination_room_id!, member.agent_id));
    const pending = move.plan.workers.filter(({ spec }) => {
      const worker = state.workers.find(item => item.worker_id === spec.worker_id);
      if (!worker || worker.hold_reason || worker.desired !== "running") {
        throw new Error(`Destination worker ${spec.worker_id} is ${worker?.hold_reason ?? worker?.desired ?? "missing"}. Resolve it and run the same move again.`);
      }
      const gen = worker.generation;
      return !gen?.pid || !worker.generation_process_started_at || gen.ended_at ||
        liveness(gen.pid, worker.generation_process_started_at) !== "alive" ||
        !targets.some(({ member, managed }) =>
          managed?.address.endsWith(`#${worker.worker_id}@${gen.generation}`) &&
          member?.harness_pid === gen.pid && member?.harness_session_id === `harness:${gen.session_id}` &&
          member?.harness_process_started_at?.trim() === worker.generation_process_started_at?.trim());
    });
    if (!pending.length) return;
    if (Date.now() >= deadline) {
      throw new Error(`Destination workers have not joined: ${pending.map(({ spec }) => spec.worker_id).join(", ")}. The move can be resumed with the same command.`);
    }
    await sleep(250);
  }
}

export async function handleRoomMove(runtime: Runtime, parsed: ParsedCommand, destinationArg: string | undefined, resolveSource: () => PathRoom): Promise<void> {
  if (!destinationArg || parsed.positionals.length > 2) throw new Error(ROOM_MOVE_USAGE);
  for (const option of parsed.options.keys()) {
    if (!["agent", "in", "print", "timeout", "json", "text"].includes(option)) throw new Error(`Unknown option --${option}.`);
    if (["agent", "in", "timeout"].includes(option) && !getStringOption(parsed, option)) throw new Error(`--${option} needs a value.`);
  }
  const timeout = parseWaitTimeout(parsed);
  if (!isPathOnlyArg(destinationArg) && ROOM_SET_NAME_PATTERN.test(destinationArg) && runtime.commands.getRoomSet(destinationArg)) {
    const candidate = path.resolve(destinationArg);
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
      throw new ProtocolError(
        "ambiguous_target",
        `"${destinationArg}" matches both saved set "${destinationArg}" and directory ${fs.realpathSync(candidate)}. Pass ./${destinationArg} to move to the directory.`
      );
    }
    throw new ProtocolError("invalid_input", `"${destinationArg}" is a saved set, not a move destination. Pass a checkout directory path.`);
  }
  const destination = fs.realpathSync(destinationArg);
  if (!fs.statSync(destination).isDirectory()) throw new Error("The destination must be a directory.");
  const source = resolveSource();
  const dataDir = resolveDataDir();
  const caller = deriveCliIdentity(parsed);
  const actor = caller.agent_id;
  const preview = hasOption(parsed, "print");
  const unlock = preview ? () => {} : acquireLaunchLock(dataDir, `move:${source.canonical_path}`);
  let releaseSource: (() => void) | undefined;
  try {
    // Capture the roster after a concurrent pane start or invite releases
    // the source lock. Keep it through the transition to closing.
    if (!preview) releaseSource = acquireLaunchLock(dataDir, source.canonical_path);
    const prior = runtime.commands.getRoomMove(source.room_id);
    if (prior && prior.destination_path !== destination) throw new Error(`A move already targets ${prior.destination_path}.`);
    const warnings = checkCheckout(source.canonical_path, destination);
    checkDeclaration(source.canonical_path, destination);
    if (!prior?.destination_room_id && runtime.commands.listRooms({ read_only: true }).rooms.some(room => room.canonical_path === destination)) {
      throw new Error(`The destination already has a room at ${destination}.`);
    }
    if (!prior?.completed_at) {
      const collidingSets = runtime.commands.checkRoomSetMoveCollision(source.canonical_path, destination);
      if (collidingSets.length > 0) {
        throw new ProtocolError(
          "target_active",
          `Moving ${source.canonical_path} to ${destination} collides with another member already in saved set ${collidingSets.join(", ")}. Remove or update the set first.`
        );
      }
    }
    const plan = prior?.plan ?? makePlan(runtime, source, destination, dataDir);
    let previewTrust: FolderTrustEntry[] = [];
    if (!prior?.completed_at) {
      checkLaunch(plan, destination, dataDir, Boolean(prior?.destination_room_id));
      previewTrust = await preflightPanes(runtime, plan, destination, actor, prior?.destination_room_id);
    }
    const roster = { panes: plan.panes, headless: plan.workers.map(item => ({ harness: item.spec.harness, worker: item.spec.worker_id })) };
    const warningsText = () => warnings.map(warning => `Warning · ${sanitizeChatText(warning)}`);
    if (preview) {
      const keeper = runtime.commands.getRoomKeeper(source.room_id);
      printResult(parsed, {
        status: "preview",
        source: source.canonical_path,
        destination,
        roster,
        warnings,
        keeper,
        ...(previewTrust.length > 0 ? { folder_trust: previewTrust } : {})
      }, () => [
        `Move preview · ${sanitizeChatText(source.canonical_path)} → ${sanitizeChatText(destination)}`,
        `Panes · ${roster.panes.join(", ") || "none"}`, `Headless · ${roster.headless.map(worker => worker.worker).join(", ") || "none"}`,
        ...(keeper ? [`Carries keeper ${keeper.alias} (${sanitizeChatText(keeper.agent_id)})`] : []),
        ...(previewTrust.length > 0 ? ["Folder trust:", ...renderFolderTrustPreviewLines(previewTrust)] : []),
        ...warningsText()
      ].join("\n"));
      return;
    }

    let move = runtime.commands.beginRoomMove({ room_id: source.room_id, actor, destination, plan, process_metadata: caller.process_metadata });
    const initial = !move.completed_at && !move.destination_room_id
      ? runtime.commands.startRoomDown({ room_id: source.room_id, agent_id: actor, process_metadata: caller.process_metadata, timeout_ms: timeout ?? 600_000, handoff: true })
      : null;
    releaseSource?.();
    releaseSource = undefined;
    let folderTrust: FolderTrustEntry[] = [];
    if (!move.completed_at) {
      if (initial) {
        await runtime.commands.flushWakes(source.room_id);
        const down = await finishRoomDown(runtime, source, actor, initial, progress => {
          if (!hasOption(parsed, "json")) process.stderr.write(`${roomDownStatusLine(progress)}\n`);
        }, caller.process_metadata);
        if (down.phase !== "down") throw new Error("The source shutdown was cancelled.");
        await verifySourceStopped(source, down, plan, dataDir, () => {
          if (!hasOption(parsed, "json")) process.stderr.write("Waiting for the source server workers to exit.\n");
        });
        const snapshot = runtime.commands.moveSnapshot(source.room_id, actor, caller.process_metadata);
        checkDeclaration(source.canonical_path, destination, true);
        move = runtime.commands.openMoveDestination(source.room_id, actor, snapshot, caller.process_metadata);
      }
      queueHeadless(move, dataDir, actor);
      folderTrust = await openPanes(runtime, move, actor, timeout);
      await waitForHeadless(runtime, move, dataDir, timeout ?? 120_000);
      move = runtime.commands.finishRoomMove(source.room_id, actor, caller.process_metadata);
    }
    const reports = runtime.commands.getRoomDown(source.room_id);
    const unpushed = reports?.members.flatMap(member => member.report?.unpushed ?? []) ?? [];
    const dirty = reports?.members.filter(member => member.report?.git_state === "dirty").map(member => member.agent_id) ?? [];
    const trustSummary = renderFolderTrustSummaryLines(folderTrust);
    printResult(parsed, { status: "moved", source: source.canonical_path, destination, roster, warnings, dirty, unpushed,
      room_id: move.destination_room_id, handoff: move.snapshot_id,
      ...(folderTrust.length > 0 ? { folder_trust: folderTrust } : {}) }, () => [
      `Moved ${sanitizeChatText(source.canonical_path)} → ${sanitizeChatText(destination)}`,
      ...trustSummary,
      ...(roster.headless.length ? [`Headless workers joined · ${roster.headless.map(worker => worker.worker).join(", ")}`] : []),
      ...(dirty.length ? [`Dirty work in the source · ${sanitizeChatText(dirty.join(", "))}`] : []),
      ...(unpushed.length ? [`Unpushed refs in the source · ${sanitizeChatText(unpushed.join(", "))}`] : []),
      ...warningsText()
    ].join("\n"));
  } finally {
    releaseSource?.();
    unlock();
  }
}
