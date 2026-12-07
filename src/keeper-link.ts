import fs from "node:fs";
import { resolveDatabasePath } from "./db.js";
import { openSqlite } from "./sqlite.js";

// A keeper the rooms server runs registers its own inbox from its own Claude
// session. That registration is the keeper's name: the server's record only
// copies it. The two are tied by the process that registered, never by name.

export interface KeeperProcess {
  session_id: string;
  pid: number;
  process_started_at: string;
}

export interface KeeperRegistration {
  alias: string;
  transport: string;
  harness_session_id: string;
  pid: number | null;
  process_started_at: string | null;
}

/** Whether one of these Claude processes, each paired with its own session, made this registration. */
export function registeredByProcess(inbox: Omit<KeeperRegistration, "alias">, processes: ReadonlyArray<KeeperProcess>): boolean {
  if (inbox.transport !== "claude_inbox") return false;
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
      "SELECT alias, transport, harness_session_id, pid, process_started_at FROM keeper_inboxes").all();
  } finally {
    db.close();
  }
}
