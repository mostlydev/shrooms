import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { confinedKeeperCommand, createKeeperProfile, inspectKeeperProfile, requireKeeperConfinement } from "./server/adapters/codex-keeper-profile.js";
import { resolveCodexExecutable } from "./server/adapters/codex.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProtocolError } from "./errors.js";
import { readKeeperRegistrations, registeredByProcess, type KeeperProcess, type KeeperRegistration } from "./keeper-link.js";
import { keeperOpenAlias, keeperRemoteTitle, planKeeperOpen } from "./keeper-open.js";
import { StartProtocolError, type Harness, type WorkerSpec } from "./server/adapter.js";
import { catalogId } from "./server/adapters/catalog.js";
import { preflightWorkerExecutable } from "./server/executable.js";
import { prepareServerRoot, workerStateDirectory } from "./server/root.js";
import { hasUnrestrictedPermissions, readServerSnapshot } from "./server/snapshot.js";
import { harnessSupportsKeeperRemoteControl, ServerStore, serverDatabasePath, type HoldReason, type KeeperRemoteLiveState } from "./server/state.js";
import { requestWorkerControl } from "./server/worker-control.js";
import { openSqlite } from "./sqlite.js";

// Keepers the rooms server starts and keeps alive. Each is a server worker
// whose spec names a keeper alias: the session joins no room and registers its
// own keeper inbox. The CLI, chat and portal all change them through here.

const WORKER_PREFIX = "keeper-";
/** A worker name holds 48 characters, the prefix included. */
const MAX_ALIAS = 48 - WORKER_PREFIX.length;

export function serverKeeperWorkerId(alias: string): string {
  return WORKER_PREFIX + keeperOpenAlias(alias);
}

export interface ServerKeeper {
  alias: string;
  harness: Harness;
  worker_id: string;
  desired: "running" | "paused" | "stopped";
  desired_version: number;
  /** Its own session has registered its inbox. The keeper's name is then the one on that inbox. */
  registered: boolean;
  hold_reason: HoldReason | null;
  /** The running generation's state, or null when none runs. */
  state: string | null;
  /** Current live generation number, or null when none runs. */
  generation: number | null;
  /** Current live generation's native session id, or null when not bound. */
  session_id: string | null;
  restricted: boolean;
  /** Whether the operator currently wants remote access enabled for this keeper. */
  remote_desired: boolean;
  /** Whether this keeper's harness supports toggling remote access. */
  remote_supported: boolean;
  /** on: confirmed link. off: confirmed off. unavailable: refused/unsupported. uncertain: unanswered. pending: awaiting confirmation. */
  remote: "on" | "off" | "unavailable" | "uncertain" | "pending";
  remote_url: string | null;
  /** The name the harness's session list is known to still show for it, when that is not its current name. */
  remote_title: string | null;
  /** Stored configured/requested model (or active override), when explicitly set. Not live thread proof. */
  configured_model?: string;
  /** Current live generation's observed model, only when backed by observed generation evidence. */
  observed_model?: string;
}

/** Validates an optional model ID for starting a server-run keeper. Omission returns undefined. */
export function normalizeKeeperStartModel(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new ProtocolError("invalid_input", "When present, model must be a string.");
  }
  if (!catalogId(raw) || /\s/.test(raw) || raw.startsWith("-")) {
    throw new ProtocolError(
      "invalid_input",
      "Model ID must be a single non-empty token without whitespace, control characters, or a leading '-'."
    );
  }
  return raw;
}

export function effectiveSpecModel(
  spec: Pick<WorkerSpec, "model" | "model_override" | "model_override_reset">
): string | null {
  return spec.model_override_reset ? null : (spec.model_override ?? spec.model ?? null);
}

interface KeeperRow {
  worker_id: string; spec_json: string; desired: ServerKeeper["desired"]; desired_version: number; hold_reason: HoldReason | null;
  state: string | null; generation: number | null; session_id: string | null;
  remote_url: string | null; remote_error: string | null; remote_generation: number | null;
  remote_title?: string | null; remote_state?: KeeperRemoteLiveState | null; remote_version?: number | null;
  thread_model?: string | null;
  thread_model_source?: string | null;
}


/** What the server's record calls the keeper. Its registration, once it has one, is the name that counts. */
function recordedAlias(row: Pick<KeeperRow, "spec_json">): string | null {
  try { return (JSON.parse(row.spec_json) as WorkerSpec).keeper?.alias ?? null; } catch { return null; }
}

function view(row: KeeperRow, registeredAs: string | null): ServerKeeper | null {
  let spec: WorkerSpec;
  try { spec = JSON.parse(row.spec_json) as WorkerSpec; } catch { return null; }
  if (!spec.keeper) return null;
  const alias = registeredAs ?? spec.keeper.alias;
  const desired = Boolean(spec.keeper.remote_control);
  // Only what the running generation reported for the current desired_version counts.
  const liveGen = row.desired === "running" && row.generation !== null && row.remote_generation === row.generation;
  const versionMatches = row.remote_version === undefined || row.remote_version === null || row.remote_version === row.desired_version;
  const confirmed = liveGen && versionMatches;
  let remote: ServerKeeper["remote"];
  if (!confirmed) {
    remote = !desired && (!liveGen || row.desired !== "running") ? "off" : "pending";
  } else if (row.remote_state === "on") {
    remote = "on";
  } else if (row.remote_state === "off") {
    remote = "off";
  } else if (row.remote_state === "uncertain" || row.remote_error === "uncertain") {
    remote = "uncertain";
  } else if (row.remote_state === "refused" || row.remote_state === "unsupported" || row.remote_error) {
    remote = "unavailable";
  } else {
    remote = !desired ? "off" : row.remote_url ? "on" : "pending";
  }
  const configuredModel = effectiveSpecModel(spec);
  const observedModel = row.generation !== null && row.thread_model_source === "observed" && catalogId(row.thread_model)
    ? row.thread_model
    : null;
  return {
    alias, harness: spec.harness, worker_id: row.worker_id, desired: row.desired, desired_version: row.desired_version,
    registered: registeredAs !== null, hold_reason: row.hold_reason, state: row.state,
    generation: row.generation, session_id: row.session_id,
    restricted: !hasUnrestrictedPermissions(spec.permissions),
    remote_desired: desired,
    remote_supported: harnessSupportsKeeperRemoteControl(spec.harness),
    remote, remote_url: remote === "on" ? row.remote_url : null,
    remote_title: remote === "on" && row.remote_url && row.remote_title && row.remote_title !== keeperRemoteTitle(alias)
      ? row.remote_title : null,
    ...(configuredModel ? { configured_model: configuredModel } : {}),
    ...(observedModel ? { observed_model: observedModel } : {})
  };
}

const KEEPER_ROWS = `SELECT w.worker_id, w.spec_json, w.desired, w.desired_version, w.hold_reason,
  k.remote_url, k.remote_error, k.remote_title, k.remote_state, k.remote_version,
  k.generation AS remote_generation, g.state, g.generation, g.session_id, g.thread_model, g.thread_model_source
  FROM workers w LEFT JOIN keeper_sessions k ON k.worker_id = w.worker_id
  LEFT JOIN generations g ON g.worker_id = w.worker_id AND g.ended_at IS NULL
    AND g.generation = (SELECT MAX(generation) FROM generations WHERE worker_id = w.worker_id)
  WHERE w.worker_id LIKE 'keeper-%' ORDER BY w.worker_id`;

const KEEPER_PROCESSES = `SELECT worker_id, session_id, pid, process_started_at FROM generations
  WHERE worker_id LIKE 'keeper-%' AND pid IS NOT NULL AND session_id IS NOT NULL AND process_started_at IS NOT NULL`;

interface Queryable {
  prepare<P extends unknown[], R>(sql: string): { all(...params: P): R[] };
}

/**
 * The server's keepers under the names their own registrations carry. A
 * rename commits in the rooms database alone, so a record that has not caught
 * up yet is still shown under the keeper's one current name.
 */
function keeperViews(db: Queryable, rows: KeeperRow[], registrations: KeeperRegistration[], hostId: string): ServerKeeper[] {
  const processes = new Map<string, KeeperProcess[]>();
  for (const row of db.prepare<[], KeeperProcess & { worker_id: string }>(KEEPER_PROCESSES).all()) {
    processes.set(row.worker_id, [...(processes.get(row.worker_id) ?? []), row]);
  }
  return rows.map((row) => {
    const own = processes.get(row.worker_id) ?? [];
    const registration = own.length ? registrations.find(entry => registeredByProcess(entry, hostId, own)) : undefined;
    return view(row, registration?.alias ?? null);
  }).filter((keeper): keeper is ServerKeeper => keeper !== null);
}

/** Every keeper the server runs. Read-only: it creates no server state and answers nothing when there is none. */
export function listServerKeepers(dataDir: string, env: NodeJS.ProcessEnv = process.env, hostId: string = os.hostname()): ServerKeeper[] {
  let database: string;
  try {
    const snapshot = readServerSnapshot(dataDir, { env });
    if (snapshot.kind !== "ready") return [];
    database = serverDatabasePath(prepareServerRoot(dataDir, env).dir);
  } catch {
    return [];
  }
  try {
    const db = openSqlite(database, { readonly: true, timeout: 25 });
    try {
      let rows: KeeperRow[];
      try {
        rows = db.prepare<[], KeeperRow>(KEEPER_ROWS).all();
      } catch {
        try {
          // A server that has not restarted since the remote_state/version migration.
          rows = db.prepare<[], KeeperRow>(KEEPER_ROWS.replace(" k.remote_state, k.remote_version,", "")).all();
        } catch {
          // A server that has not restarted since the update may also lack newer title or model columns.
          rows = db.prepare<[], KeeperRow>(
            KEEPER_ROWS.replace(" k.remote_title, k.remote_state, k.remote_version,", "").replace(", g.thread_model, g.thread_model_source", "")
          ).all();
        }
      }
      return keeperViews(db, rows, readKeeperRegistrations(dataDir), hostId);
    } finally {
      db.close();
    }
  } catch {
    // A server database from before keepers has no keeper table.
    return [];
  }
}

function openStore(dataDir: string, env: NodeJS.ProcessEnv): ServerStore {
  const snapshot = readServerSnapshot(dataDir, { env });
  if (snapshot.kind !== "ready" || snapshot.daemon !== "running") {
    throw new ProtocolError("server_not_running",
      "The rooms server is not running, so it cannot keep a keeper alive. Start it with `rooms server run` " +
      "(`rooms up --headless` starts it on macOS), or open a desktop keeper with `rooms keeper open <name>`.");
  }
  return new ServerStore(serverDatabasePath(prepareServerRoot(dataDir, env).dir));
}

/** Where the registrations are read, and which machine's count as the server's own. */
interface Where { dataDir: string; hostId: string }

function here(dataDir: string, hostId?: string): Where {
  return { dataDir, hostId: hostId ?? os.hostname() };
}

/**
 * The server's keepers inside a server write, with each record brought up to
 * the name its registration carries: a rename that was interrupted after the
 * rooms database took it is finished here.
 */
function keepersInStore(store: ServerStore, where: Where): ServerKeeper[] {
  const rows = store.db.prepare<[], KeeperRow>(KEEPER_ROWS).all();
  const keepers = keeperViews(store.db, rows, readKeeperRegistrations(where.dataDir), where.hostId);
  for (const keeper of keepers) {
    const recorded = recordedAlias(rows.find(row => row.worker_id === keeper.worker_id)!);
    if (recorded && recorded !== keeper.alias) store.renameKeeper(keeper.worker_id, recorded, keeper.alias, "server", new Date().toISOString());
  }
  return keepers;
}

/** The keeper with this name. A renamed keeper keeps the record it started with, so the name is never read from the record's id. */
function current(store: ServerStore, where: Where, alias: string): ServerKeeper | null {
  const name = keeperOpenAlias(alias);
  return keepersInStore(store, where).find(keeper => keeper.alias === name) ?? null;
}

function ensureFolder(folder: string): void {
  const existing = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
    throw new ProtocolError("invalid_input", `The keepers folder ${folder} is not a plain directory. Remove it and try again.`);
  }
  if (!existing) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
}

export interface StartServerKeeperInput {
  alias: string;
  actor: string;
  /** Which harness runs it. Claude by default. Codex always uses a private profile. */
  harness?: Harness;
  /** Lets the keeper use tools without asking. The default declines anything but room commands and reads. */
  full?: boolean;
  /** False starts it without the harness's remote access. */
  remote?: boolean;
  /** Optional starting model ID. Omission keeps the harness default (or preserves an existing keeper's setting). */
  model?: string;
  /** The alias's registered inbox, if any: whether its session is alive. */
  registration: { reachable: boolean } | null;
  /** This machine's id in the rooms database; the system's own by default. */
  hostId?: string;
  roomCovers: (folder: string) => boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => string;
}

function privateProfile<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof StartProtocolError) throw new ProtocolError("invalid_input", error.message);
    throw error;
  }
}

/**
 * Starts a keeper the server keeps alive, or continues one it already has.
 * An alias some other live session holds is refused. One whose record the
 * server still has is taken up again in its own session.
 */
export function startServerKeeper(dataDir: string, input: StartServerKeeperInput): { status: "started" | "resumed" | "running" | "sign_in_needed"; keeper: ServerKeeper } {
  const env = input.env ?? process.env;
  const alias = keeperOpenAlias(input.alias);
  const requestedModel = normalizeKeeperStartModel(input.model);
  if (input.harness === "codex") {
    if (!input.actor.startsWith("human:")) throw new ProtocolError("operator_only", "Only an operator can start a Codex keeper.");
    if (input.full || input.remote) throw new ProtocolError("invalid_input", "Codex keepers do not support full access or remote control.");
    if (process.platform !== "darwin") throw new ProtocolError("invalid_input", "Codex keeper isolation requires macOS.");
    privateProfile(requireKeeperConfinement);
  } else if ((input.harness ?? "claude") !== "claude") {
    throw new ProtocolError("invalid_input", "Choose claude or codex.");
  }
  const at = (input.now ?? (() => new Date().toISOString()))();
  const store = openStore(dataDir, env);
  try {
    // One write from the check to the change, so the server cannot retire the record in between.
    return store.transaction(() => startInStore(store, dataDir, input, env, alias, requestedModel, at));
  } finally {
    store.close();
  }
}

function startInStore(store: ServerStore, dataDir: string, input: StartServerKeeperInput, env: NodeJS.ProcessEnv,
  alias: string, requestedModel: string | undefined, at: string): { status: "started" | "resumed" | "running" | "sign_in_needed"; keeper: ServerKeeper } {
  {
    const where = here(dataDir, input.hostId);
    const existing = current(store, where, alias);
    if (existing) {
      if (existing.harness !== (input.harness ?? "claude"))
        throw new ProtocolError("keeper_alias_in_use", "That name already belongs to another harness.");
      const existingSpec = JSON.parse(store.worker(existing.worker_id)!.spec_json) as WorkerSpec;
      const storedModel = effectiveSpecModel(existingSpec);
      if (requestedModel !== undefined && requestedModel !== storedModel) {
        const configuredLabel = storedModel
          ? `configured model ${storedModel}`
          : "the configured harness default model";
        const observedSuffix = existing.observed_model && existing.observed_model !== storedModel
          ? ` (observed live model ${existing.observed_model})`
          : "";
        throw new ProtocolError(
          "invalid_input",
          `Keeper ${alias} already has ${configuredLabel}${observedSuffix}. ` +
          `Omit the model option to reuse it, or choose another keeper name.`
        );
      }
      if (existing.harness === "codex" && (existing.hold_reason === "auth_required" || existing.hold_reason === "wrong_auth_mode")) {
        const profile = existingSpec.keeper?.profile_id;
        if (!profile) throw new ProtocolError("invalid_input", "Missing private profile.");
        if (privateProfile(() => inspectKeeperProfile(workerStateDirectory(prepareServerRoot(dataDir, env)), profile)).signInNeeded)
          return { status: "sign_in_needed", keeper: existing };
      }
      if (existing.desired === "stopped") {
        throw new ProtocolError("target_active", `Keeper ${alias} is still stopping. Try again in a few seconds.`);
      }
      if (existing.desired === "running" && !existing.hold_reason) return { status: "running", keeper: existing };
      // Paused or held: the same session and remote entry continue.
      // A renamed keeper keeps the record it started with, so the record is the one found, never one named after the alias.
      requestWorkerControl(store, "resume", existing.worker_id, input.actor, at);
      return { status: "resumed", keeper: current(store, where, alias)! };
    }
    // Only a new record is named after its alias, so only a new name has to fit a worker name.
    if (alias.length > MAX_ALIAS) {
      throw new ProtocolError("invalid_input", `A server-run keeper's name holds up to ${MAX_ALIAS} characters.`);
    }
    const workerId = serverKeeperWorkerId(alias);
    if (store.worker(workerId)) {
      // Either some other worker, or the record of a keeper that started with this name and was renamed since.
      throw new ProtocolError("invalid_input", `The server already has a record named ${workerId}. Choose another name.`);
    }
    // Read again inside this write: a rename to this name holds the same write while it commits.
    const registered = input.registration ?? (readKeeperRegistrations(dataDir).some(entry => entry.alias === alias) ? { reachable: true } : null);
    if (registered) {
      throw new ProtocolError("keeper_alias_in_use", registered.reachable
        ? `A keeper named ${alias} is already registered and reachable. Choose another name.`
        : `A keeper named ${alias} is registered to a session that is not running. Reopen that session, ` +
          `or remove it with rooms keeper unregister ${alias}, then start again.`);
    }
    if (input.harness === "codex") {
      const state = workerStateDirectory(prepareServerRoot(dataDir, env));
      if (input.roomCovers(state)) throw new ProtocolError("invalid_input", "The private keeper folder cannot be inside a room.");
      const profile = randomBytes(16).toString("hex");
      const cwd = privateProfile(() => createKeeperProfile(state, profile));
      store.addWorker({ worker_id: workerId, harness: "codex", cwd, env: [],
        permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" },
        ...(requestedModel ? { model: requestedModel } : {}),
        keeper: { alias, profile_id: profile, remote_control: false } }, input.actor, at);
      store.hold(workerId, "auth_required", at);
      return { status: "sign_in_needed", keeper: current(store, where, alias)! };
    }
    const plan = planKeeperOpen({ alias, harness: "claude", dataDir, homeDir: input.homeDir, aliasTaken: () => false, roomCovers: input.roomCovers });
    // A rehearsal keeps its keeper sessions out of the real keepers folder.
    const override = env.TT_KEEPERS_DIR?.trim();
    const folder = override ? path.resolve(override) : plan.folder;
    if (override && input.roomCovers(folder)) {
      throw new ProtocolError("invalid_input", `The keepers folder ${folder} is inside a room. A keeper session cannot start there.`);
    }
    ensureFolder(folder);
    const spec: WorkerSpec = {
      worker_id: workerId, harness: "claude", cwd: fs.realpathSync(folder),
      permissions: { harness: "claude", mode: input.full ? "bypassPermissions" : "default" },
      env: env.PATH ? [{ name: "PATH", from: "literal", value: env.PATH }] : [],
      ...(requestedModel ? { model: requestedModel } : {}),
      keeper: { alias, remote_control: input.remote !== false }
    };
    preflightWorkerExecutable(spec);
    store.addWorker(spec, input.actor, at);
    return { status: "started", keeper: current(store, where, alias)! };
  }
}

function existingKeeper(store: ServerStore, where: Where, alias: string): ServerKeeper {
  const keeper = current(store, where, alias);
  if (!keeper) {
    throw new ProtocolError("unknown_target",
      `The server runs no keeper named ${keeperOpenAlias(alias)}. \`rooms keeper list\` shows every keeper; a desktop keeper is stopped by closing its session.`);
  }
  return keeper;
}

/** Asks the server to stop a keeper. Once its process is gone the server unregisters its inbox and forgets it. */
export function stopServerKeeper(dataDir: string, input: { alias: string; actor: string; env?: NodeJS.ProcessEnv; now?: () => string; hostId?: string }): ServerKeeper {
  const store = openStore(dataDir, input.env ?? process.env);
  try {
    return store.transaction(() => {
      const keeper = existingKeeper(store, here(dataDir, input.hostId), input.alias);
      requestWorkerControl(store, "stop", keeper.worker_id, input.actor, (input.now ?? (() => new Date().toISOString()))());
      return { ...keeper, desired: "stopped" as const };
    });
  } finally {
    store.close();
  }
}

/** Restarts a keeper in the same session, so its conversation and remote entry continue. */
export function restartServerKeeper(dataDir: string, input: { alias: string; actor: string; env?: NodeJS.ProcessEnv; now?: () => string; hostId?: string }): ServerKeeper {
  const store = openStore(dataDir, input.env ?? process.env);
  try {
    return store.transaction(() => {
      const keeper = existingKeeper(store, here(dataDir, input.hostId), input.alias);
      // A keeper being stopped is about to be forgotten; bringing it back here would race that.
      if (keeper.desired === "stopped") {
        throw new ProtocolError("target_active", `Keeper ${keeper.alias} is stopping. Start it again with rooms keeper start ${keeper.alias} once it is gone.`);
      }
      const at = (input.now ?? (() => new Date().toISOString()))();
      if (keeper.desired !== "running" || keeper.hold_reason) requestWorkerControl(store, "resume", keeper.worker_id, input.actor, at);
      else requestWorkerControl(store, "restart", keeper.worker_id, input.actor, at);
      return current(store, here(dataDir, input.hostId), input.alias)!;
    });
  } finally {
    store.close();
  }
}

/** The server's records for a rename to check, or null when this machine has never had a rooms server. */
function storeForRename(dataDir: string, env: NodeJS.ProcessEnv): ServerStore | null {
  const snapshot = readServerSnapshot(dataDir, { env });
  if (snapshot.kind === "none") return null;
  if (snapshot.kind !== "ready") {
    // Not proof that the server runs no keeper by either name.
    throw new ProtocolError("server_not_running",
      "The rooms server's records cannot be read right now, so the new name cannot be checked against the keepers it runs. " +
      "Check `rooms server status`, then rename again.");
  }
  return new ServerStore(serverDatabasePath(prepareServerRoot(dataDir, env).dir));
}

/**
 * Renames any keeper. The registration in the rooms database is the keeper's
 * name, and `renameRegistration` is the one commit: everything before it only
 * checks, and the server's record of a keeper it runs is a copy that this
 * write, or the next reader after an interruption, brings up to date.
 *
 * The whole rename holds one server write, so a keeper cannot be started
 * under the new name meanwhile. A name is refused when a keeper the server
 * runs has it, registered or not, and when the server's record
 * `keeper-<name>` belongs to another keeper that started with that name.
 */
export function renameKeeperRecord(dataDir: string, input: {
  alias: string; newAlias: string; actor: string; renameRegistration: (from: string, to: string) => void;
  env?: NodeJS.ProcessEnv; now?: () => string; hostId?: string;
}): ServerKeeper | null {
  const from = input.alias.trim().toLowerCase();
  const next = keeperOpenAlias(input.newAlias);
  const store = storeForRename(dataDir, input.env ?? process.env);
  if (!store) {
    input.renameRegistration(from, next);
    return null;
  }
  try {
    return store.transaction(() => {
      const where = here(dataDir, input.hostId);
      const keepers = keepersInStore(store, where);
      const keeper = keepers.find(entry => entry.alias === from) ?? null;
      if (keeper && next === keeper.alias) throw new ProtocolError("invalid_input", `The keeper is already called ${next}.`);
      if (keepers.some(entry => entry.alias === next)) throw new ProtocolError("keeper_alias_in_use", `Another keeper is already called ${next}.`);
      const holder = store.worker(WORKER_PREFIX + next);
      if (holder && holder.worker_id !== keeper?.worker_id) {
        const started = keepers.find(entry => entry.worker_id === holder.worker_id);
        throw new ProtocolError("keeper_alias_in_use", started
          ? `The server keeps the name ${next} for keeper ${started.alias}, which started with it. Choose another name.`
          : `The server already has a record named ${holder.worker_id}. Choose another name.`);
      }
      if (keeper?.desired === "stopped") throw new ProtocolError("target_active", `Keeper ${keeper.alias} is stopping and cannot be renamed.`);
      if (keeper && !keeper.registered) {
        // Its session is about to register under the old name; renaming now would leave the two apart.
        throw new ProtocolError("target_active", `Keeper ${keeper.alias} has not registered yet. Rename it once it has.`);
      }
      input.renameRegistration(from, next);
      if (!keeper) return null;
      store.renameKeeper(keeper.worker_id, keeper.alias, next, input.actor, (input.now ?? (() => new Date().toISOString()))());
      return keepersInStore(store, where).find(entry => entry.worker_id === keeper.worker_id)!;
    });
  } finally {
    store.close();
  }
}

/** Only the interactive operator CLI may invoke this. No credentials pass through rooms. */
export function signInServerKeeper(dataDir: string, alias: string, actor: string): void {
  if (!actor.startsWith("human:") || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new ProtocolError("operator_only", "Sign in from an interactive operator terminal.");
  privateProfile(requireKeeperConfinement);
  const env = process.env;
  const wanted = keeperOpenAlias(alias);
  const state = workerStateDirectory(prepareServerRoot(dataDir, env));
  const store = openStore(dataDir, env);
  try {
    const keeper = existingKeeper(store, here(dataDir), wanted);
    if (keeper.harness !== "codex" || (keeper.hold_reason !== "auth_required" && keeper.hold_reason !== "wrong_auth_mode") || keeper.desired !== "running" ||
        store.latestGeneration(keeper.worker_id)?.ended_at === null)
      throw new ProtocolError("invalid_input", "Only an inactive Codex keeper waiting for sign-in can use this command.");
    const spec = JSON.parse(store.worker(keeper.worker_id)!.spec_json) as WorkerSpec;
    const profile = spec.keeper?.profile_id;
    if (!profile) throw new ProtocolError("invalid_input", "Missing private profile.");
    const launch = privateProfile(() => confinedKeeperCommand(state, profile, resolveCodexExecutable(env)));
    if (launch.cwd !== spec.cwd) throw new ProtocolError("invalid_input", "The private keeper folder changed.");
    const lock = path.join(path.dirname(launch.cwd), "sign-in");
    fs.writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
    try {
      const current = existingKeeper(store, here(dataDir), wanted);
      if (current.worker_id !== keeper.worker_id || current.desired !== "running" || current.hold_reason !== keeper.hold_reason ||
          store.latestGeneration(current.worker_id)?.ended_at === null ||
          store.worker(current.worker_id)?.spec_json !== JSON.stringify(spec)) {
        throw new ProtocolError("keeper_changed", "The keeper changed. Check rooms keeper list before signing in.");
      }
      process.stdout.write(`Signing in to the private Codex profile for keeper ${wanted}.\n`);
      const login = spawnSync(launch.command, [...launch.args.slice(0, -3), "login", "--device-auth"], {
        cwd: launch.cwd, env: launch.env, stdio: "inherit", timeout: 600_000
      });
      if (login.status !== 0)
        throw new ProtocolError("invalid_input", "Private sign-in did not complete. The keeper is still held.");
    } finally { fs.unlinkSync(lock); }
    if (privateProfile(() => inspectKeeperProfile(state, profile)).signInNeeded) throw new ProtocolError("invalid_input", "Sign-in still needed.");
    process.stdout.write(`Run rooms keeper start ${wanted} --harness codex to continue.\n`);
  } finally { store.close(); }
}

/**
 * Requests toggling remote access for an exact running server-run keeper.
 * Serializes inside the server write lock against startup, rename, and restart.
 */
export function setServerKeeperRemoteControl(dataDir: string, input: {
  alias: string;
  worker_id: string;
  generation: number;
  session_id: string;
  expected_version: number;
  enabled: boolean;
  actor: string;
  verifyRegistration?: (keeper: ServerKeeper) => void;
  env?: NodeJS.ProcessEnv;
  now?: () => string;
  hostId?: string;
}): ServerKeeper {
  if (!input.actor.startsWith("human:")) {
    throw new ProtocolError("operator_only", "Only an operator can change keeper remote control.");
  }
  const store = openStore(dataDir, input.env ?? process.env);
  try {
    return store.transaction(() => {
      const where = here(dataDir, input.hostId);
      const keeper = existingKeeper(store, where, input.alias);
      if (keeper.worker_id !== input.worker_id) {
        throw new ProtocolError("keeper_changed", `Keeper ${keeper.alias} was replaced. Refresh and try again.`);
      }
      input.verifyRegistration?.(keeper);
      store.setKeeperRemoteControl({
        worker_id: keeper.worker_id,
        alias: keeper.alias,
        generation: input.generation,
        session_id: input.session_id,
        expected_version: input.expected_version,
        enabled: input.enabled,
        actor: input.actor,
        at: (input.now ?? (() => new Date().toISOString()))()
      });
      return keepersInStore(store, where).find(entry => entry.worker_id === keeper.worker_id)!;
    });
  } finally {
    store.close();
  }
}

/** One line of status for a keeper the server runs. */
export function serverKeeperLine(keeper: ServerKeeper): string {
  if (keeper.harness === "codex" && (keeper.hold_reason === "auth_required" || keeper.hold_reason === "wrong_auth_mode"))
    return `server-run · Codex · sign-in needed · rooms keeper sign-in ${keeper.alias} in an operator terminal`;
  const state = keeper.desired === "stopped" ? "stopping"
    : keeper.hold_reason ? `held: ${keeper.hold_reason}` : keeper.desired === "paused" ? "paused" : keeper.state ?? "starting";
  const remote = keeper.remote === "on" ? `Remote Control ${keeper.remote_url}`
    : keeper.remote === "off" ? "Remote Control off"
      : keeper.remote === "uncertain"
        ? (keeper.remote_desired === false ? "Remote Control disable uncertain" : "Remote Control uncertain")
        : keeper.remote === "unavailable"
          ? (keeper.remote_desired === false ? "Remote Control disable refused" : "Remote Control unavailable")
          : (keeper.remote_desired === false ? "Remote Control pending (turning off)" : "Remote Control pending");
  // A rename the harness has not taken, or will not take, leaves the old title in its list.
  const title = keeper.remote_title ? ` · Claude's session list still shows "${keeper.remote_title}"` : "";
  return `server-run · ${state} · ${keeper.restricted ? "restricted" : "full access"} · ${remote}${title}`;
}
