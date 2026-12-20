import fs from "node:fs";
import { resolveDatabasePath } from "./db.js";
import { openSqlite } from "./sqlite.js";

// Claude registers its own inbox. For a private Codex thread the daemon
// registers the inbox. That registration is the keeper's name: the server's record only
// copies it. The two are tied by the process that registered, never by name.

export interface KeeperProcess {
  session_id: string;
  pid: number;
  process_started_at: string;
}

export interface KeeperRegistration {
  alias: string;
  host_id: string;
  transport: string;
  harness_session_id: string;
  pid: number | null;
  process_started_at: string | null;
}

/**
 * Whether one of this machine's keeper processes, each paired with its own session, made this registration.
 * A registration from another machine is never the server's own, whatever its session and process say.
 */
export function registeredByProcess(inbox: Omit<KeeperRegistration, "alias">, hostId: string, processes: ReadonlyArray<KeeperProcess>): boolean {
  if (inbox.host_id !== hostId || (inbox.transport !== "claude_inbox" && inbox.transport !== "server_codex")) return false;
  const started = (inbox.process_started_at ?? "").trim();
  return processes.some(process => inbox.harness_session_id === `harness:${process.session_id}` &&
    inbox.pid === process.pid && started !== "" && started === process.process_started_at.trim());
}

/** Every registered keeper, read without opening the rooms service. Nothing when no room data exists yet. */
export function readKeeperRegistrations(dataDir: string): KeeperRegistration[] {
  const database = resolveDatabasePath({ dataDir });
  if (!fs.existsSync(database)) return [];
  const db = openSqlite(database, { readonly: true, timeout: 2000 });
  try {
    const table = db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'keeper_inboxes'").get();
    if (!table) return [];
    return db.prepare<[], KeeperRegistration>(
      "SELECT alias, host_id, transport, harness_session_id, pid, process_started_at FROM keeper_inboxes").all();
  } finally {
    db.close();
  }
}

/** Internal to the daemon and its in-process room bridge. Never a visitor endpoint. */
export interface CodexKeeperOwner extends KeeperProcess {
  worker_id: string;
  generation: number;
  alias: string;
  inbox_id: string;
  /** Previous process evidence comes from this worker's generation journal. */
  previous: Array<KeeperProcess & { generation: number }>;
  current(): boolean;
}
