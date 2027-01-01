import { createHash } from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { openSqlite, type SqliteDatabase } from "./sqlite.js";
import { resolveDataDir } from "./config.js";
import { seedMapWorld } from "./map-world.js";
import { RENAME_NOTICE_ID } from "./profile-notices.js";
import { membershipGcSchema } from "./server/membership-gc.js";

export type { SqliteDatabase } from "./sqlite.js";

export interface OpenDatabaseOptions {
  dbPath?: string;
  dataDir?: string;
  filesystemTypeOptions?: FilesystemTypeOptions;
}

export type FilesystemExecFile = (
  file: string,
  args: readonly string[],
  options: {
    encoding: "utf8";
    stdio: ["ignore", "pipe", "ignore"];
  }
) => string;

export interface FilesystemTypeOptions {
  platform?: NodeJS.Platform;
  execFile?: FilesystemExecFile;
}

interface Migration {
  id: number;
  name: string;
  up: string;
  /** Runs in the same transaction; `existing` is false while a new profile is created. */
  after?: (db: SqliteDatabase, context: { existing: boolean }) => void;
}

const migrations: Migration[] = [
  {
    id: 1,
    name: "initial_schema",
    up: `
      CREATE TABLE path_rooms (
        room_id TEXT PRIMARY KEY,
        canonical_path TEXT NOT NULL,
        sequence_index INTEGER NOT NULL DEFAULT 0,
        owner TEXT,
        reserved_for TEXT,
        pending_handoff_event_seq INTEGER,
        turn_id INTEGER NOT NULL DEFAULT 0,
        lease_id TEXT,
        lease_expires_at TEXT,
        claim_expires_at TEXT,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (canonical_path)
      );

      CREATE INDEX path_rooms_canonical_path_idx
        ON path_rooms (canonical_path);

      CREATE TABLE room_members (
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        joined_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        status TEXT NOT NULL,
        PRIMARY KEY (room_id, agent_id),
        FOREIGN KEY (room_id) REFERENCES path_rooms(room_id)
      );

      CREATE TABLE room_events (
        event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL,
        turn_id INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        from_agent_id TEXT,
        to_agent_id TEXT,
        handoff_json TEXT,
        reason TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (room_id) REFERENCES path_rooms(room_id)
      );

      CREATE INDEX room_events_room_seq_idx
        ON room_events (room_id, event_seq);

      CREATE INDEX room_events_room_turn_idx
        ON room_events (room_id, turn_id);
    `
  },
  {
    id: 2,
    name: "room_member_process_metadata",
    up: `
      ALTER TABLE room_members ADD COLUMN host_id TEXT;
      ALTER TABLE room_members ADD COLUMN pid INTEGER;
      ALTER TABLE room_members ADD COLUMN process_started_at TEXT;
      ALTER TABLE room_members ADD COLUMN session_kind TEXT NOT NULL DEFAULT 'harness_cli';
      ALTER TABLE room_members ADD COLUMN display_name TEXT;
    `
  },
  {
    id: 3,
    name: "non_owner_notes",
    up: `
      CREATE TABLE notes (
        note_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        turn_id INTEGER,
        author_agent_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by_agent_id TEXT,
        FOREIGN KEY (room_id) REFERENCES path_rooms(room_id) ON DELETE CASCADE
      );

      CREATE INDEX notes_by_room_created
        ON notes (room_id, created_at, note_id);
    `
  },
  {
    id: 4,
    name: "room_member_wait_presence",
    up: `
      ALTER TABLE room_members ADD COLUMN last_wait_at TEXT;
    `
  },
  {
    id: 5,
    name: "room_events_payload_json",
    up: `
      ALTER TABLE room_events ADD COLUMN payload_json TEXT;
    `
  },
  {
    id: 6,
    name: "room_member_harness_instance_metadata",
    up: `
      ALTER TABLE room_members ADD COLUMN harness_name TEXT;
      ALTER TABLE room_members ADD COLUMN harness_session_id TEXT;
      ALTER TABLE room_members ADD COLUMN harness_host_id TEXT;
      ALTER TABLE room_members ADD COLUMN harness_pid INTEGER;
      ALTER TABLE room_members ADD COLUMN harness_process_started_at TEXT;
    `
  },
  {
    id: 7,
    name: "room_member_last_park_hint_event_seq",
    up: `
      ALTER TABLE room_members ADD COLUMN last_park_hint_event_seq INTEGER;
    `
  },
  {
    id: 8,
    name: "wait_intent_and_standby",
    up: `
      ALTER TABLE room_members ADD COLUMN wait_intent TEXT;
      ALTER TABLE room_members ADD COLUMN standby_transport TEXT;
      ALTER TABLE room_members ADD COLUMN standby_workspace_id TEXT;
      ALTER TABLE room_members ADD COLUMN standby_surface_id TEXT;
      ALTER TABLE room_members ADD COLUMN standby_generation INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE room_members ADD COLUMN standby_wake_pending INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE room_members ADD COLUMN standby_registered_at TEXT;
      ALTER TABLE room_members ADD COLUMN standby_last_error TEXT;
      ALTER TABLE room_members ADD COLUMN standby_delivered_at TEXT;
      UPDATE room_members
      SET wait_intent = 'active'
      WHERE last_wait_at IS NOT NULL;
    `
  },
  {
    id: 9,
    name: "foreground_wait_receivers",
    up: `
      ALTER TABLE room_members
        ADD COLUMN receiver_generation INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE room_receivers (
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        receiver_id TEXT NOT NULL,
        harness_session_id TEXT,
        host_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        process_started_at TEXT NOT NULL,
        cursor_event_seq INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        registered_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        PRIMARY KEY (room_id, agent_id),
        UNIQUE (receiver_id),
        FOREIGN KEY (room_id, agent_id)
          REFERENCES room_members(room_id, agent_id) ON DELETE CASCADE
      );

      CREATE INDEX room_receivers_room_idx
        ON room_receivers (room_id, agent_id);
    `
  },
  {
    id: 10,
    name: "interrupt_wake_endpoints",
    up: `
      ALTER TABLE room_members ADD COLUMN wake_workspace_id TEXT;
      ALTER TABLE room_members ADD COLUMN wake_surface_id TEXT;
      ALTER TABLE room_members ADD COLUMN wake_endpoint_session_id TEXT;
      ALTER TABLE room_members ADD COLUMN wake_endpoint_recorded_at TEXT;
      ALTER TABLE room_members ADD COLUMN wake_interrupt_delivered_at TEXT;
    `
  },
  {
    id: 11,
    name: "interrupt_wake_endpoint_generation",
    up: `
      ALTER TABLE room_members
        ADD COLUMN wake_endpoint_generation INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    id: 12,
    name: "native_wake_endpoints",
    up: `
      CREATE TABLE member_wake_endpoints (
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        transport TEXT NOT NULL,
        address TEXT NOT NULL,
        secret TEXT,
        harness_session_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        recorded_at TEXT NOT NULL,
        wake_pending INTEGER NOT NULL DEFAULT 0,
        wake_reason TEXT,
        wake_from_agent_id TEXT,
        awaiting_wait INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        last_status TEXT,
        last_error TEXT,
        PRIMARY KEY (room_id, agent_id, transport),
        FOREIGN KEY (room_id, agent_id)
          REFERENCES room_members(room_id, agent_id) ON DELETE CASCADE
      );
    `
  },
  {
    id: 13,
    name: "native_wake_batch_cursor",
    up: `
      ALTER TABLE member_wake_endpoints ADD COLUMN wake_event_seq INTEGER;
    `
  },
  {
    id: 14,
    name: "unified_wake_batches",
    up: `
      ALTER TABLE member_wake_endpoints ADD COLUMN batch_id TEXT;
      ALTER TABLE member_wake_endpoints ADD COLUMN dispatch_event_seq INTEGER;
      INSERT OR IGNORE INTO member_wake_endpoints
        (room_id, agent_id, transport, address, secret, harness_session_id, host_id, generation, recorded_at)
      SELECT room_id, agent_id, 'cmux',
        json_object('workspace_id', COALESCE(standby_workspace_id, wake_workspace_id),
                    'surface_id', COALESCE(standby_surface_id, wake_surface_id)), NULL,
        COALESCE(harness_session_id, 'member:' || agent_id),
        COALESCE(harness_host_id, host_id, ''), 1,
        COALESCE(standby_registered_at, wake_endpoint_recorded_at, joined_at)
      FROM room_members
      WHERE (standby_transport = 'cmux' AND standby_workspace_id IS NOT NULL AND standby_surface_id IS NOT NULL)
         OR (wake_workspace_id IS NOT NULL AND wake_surface_id IS NOT NULL AND wake_endpoint_session_id = harness_session_id);
    `
  },
  {
    id: 15,
    name: "forced_interrupt_deliveries",
    up: `
      CREATE TABLE interrupt_deliveries (
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        event_seq INTEGER NOT NULL,
        harness_session_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        attempted_at TEXT,
        transport TEXT,
        error TEXT,
        PRIMARY KEY (room_id, agent_id, event_seq),
        FOREIGN KEY (room_id, agent_id) REFERENCES room_members(room_id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (event_seq) REFERENCES room_events(event_seq) ON DELETE CASCADE
      );
      CREATE INDEX interrupt_deliveries_pending ON interrupt_deliveries(status, room_id);
    `
  },
  {
    id: 16,
    name: "message_receipts",
    up: `
      CREATE TABLE message_receipts (
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        event_seq INTEGER NOT NULL,
        delivered_at TEXT NOT NULL,
        PRIMARY KEY (room_id, agent_id, event_seq),
        FOREIGN KEY (room_id, agent_id) REFERENCES room_members(room_id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (event_seq) REFERENCES room_events(event_seq) ON DELETE CASCADE
      );
    `
  },
  {
    id: 17,
    name: "native_event_acceptance",
    up: `
      CREATE TABLE native_event_receipts (
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        event_seq INTEGER NOT NULL,
        consumed_at TEXT,
        acknowledged_at TEXT,
        PRIMARY KEY (room_id, agent_id, event_seq),
        FOREIGN KEY (room_id, agent_id) REFERENCES room_members(room_id, agent_id) ON DELETE CASCADE,
        FOREIGN KEY (event_seq) REFERENCES room_events(event_seq) ON DELETE CASCADE
      );
      CREATE TABLE native_delivery_batches (
        token TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        harness_session_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        event_seqs_json TEXT NOT NULL,
        acknowledged_at TEXT,
        FOREIGN KEY (room_id, agent_id) REFERENCES room_members(room_id, agent_id) ON DELETE CASCADE
      );
    `
  },
  {
    id: 18,
    name: "native_batch_retry_age",
    up: `ALTER TABLE member_wake_endpoints ADD COLUMN batch_started_at TEXT;`
  },
  {
    id: 19,
    name: "hook_delivery_reservations",
    up: `
      ALTER TABLE native_delivery_batches ADD COLUMN source TEXT NOT NULL DEFAULT 'native';
      ALTER TABLE native_delivery_batches ADD COLUMN created_at TEXT;
      CREATE INDEX hook_delivery_pending ON native_delivery_batches(room_id, agent_id, source, created_at);
    `
  },
  {
    id: 20,
    name: "ended_harness_sessions",
    up: `CREATE TABLE ended_harness_sessions (
      harness_name TEXT NOT NULL,
      session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      process_started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      PRIMARY KEY (harness_name, session_id, host_id, pid, process_started_at)
    );
    CREATE INDEX ended_harness_sessions_age ON ended_harness_sessions(ended_at);
    CREATE TABLE ended_room_members (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      harness_name TEXT NOT NULL, session_id TEXT NOT NULL, host_id TEXT NOT NULL,
      pid INTEGER NOT NULL, process_started_at TEXT NOT NULL,
      PRIMARY KEY (room_id, agent_id)
    );`
  },
  {
    id: 21,
    name: "room_roles",
    up: `CREATE TABLE room_roles (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      subject TEXT NOT NULL,
      roles_json TEXT NOT NULL,
      set_by TEXT,
      set_at TEXT NOT NULL,
      PRIMARY KEY (room_id, subject)
    );
    ALTER TABLE path_rooms ADD COLUMN roles_version INTEGER NOT NULL DEFAULT 0;`
  },
  {
    id: 22,
    name: "codex_turn_activity",
    up: `CREATE TABLE codex_turn_activity (
      session_id TEXT NOT NULL, host_id TEXT NOT NULL, pid INTEGER NOT NULL,
      process_started_at TEXT NOT NULL, turn_id TEXT NOT NULL,
      active INTEGER NOT NULL, updated_at TEXT NOT NULL,
      last_hook_event_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, host_id, pid, process_started_at)
    );`
  },
  {
    id: 23,
    name: "visitor_requests",
    up: `CREATE TABLE visitor_requests (
      request_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      requester_agent_id TEXT NOT NULL,
      request_key TEXT,
      payload_digest TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      recipients_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX visitor_requests_room ON visitor_requests (room_id);
    CREATE UNIQUE INDEX visitor_requests_key ON visitor_requests (requester_agent_id, request_key)
      WHERE request_key IS NOT NULL;
    CREATE TABLE visitor_replies (
      request_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      PRIMARY KEY (request_id, event_seq)
    );`
  },
  {
    id: 24,
    name: "wake_error_detail",
    up: `ALTER TABLE member_wake_endpoints ADD COLUMN last_error_detail TEXT;`
  },
  {
    id: 25,
    name: "human_message_acknowledgements",
    up: `CREATE TABLE human_message_acknowledgements (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      human_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL REFERENCES room_events(event_seq) ON DELETE CASCADE,
      acknowledged_at TEXT NOT NULL,
      PRIMARY KEY (room_id, human_id, event_seq)
    );
    CREATE TABLE human_attention_start (id INTEGER PRIMARY KEY CHECK (id = 1), event_seq INTEGER NOT NULL);
    INSERT INTO human_attention_start SELECT 1, COALESCE(MAX(event_seq), 0) FROM room_events;`
  },
  {
    id: 26,
    name: "human_chat_preferences",
    up: `CREATE TABLE human_chat_preferences (
      human_id TEXT PRIMARY KEY,
      theme TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`
  },
  {
    id: 27,
    name: "human_chat_clear_cursors",
    up: `CREATE TABLE human_chat_cursors (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      human_id TEXT NOT NULL,
      cleared_through_event_seq INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, human_id)
    );`
  },
  {
    id: 28,
    name: "native_steering_result",
    up: `ALTER TABLE native_delivery_batches ADD COLUMN delivery_mode TEXT;
    ALTER TABLE native_delivery_batches ADD COLUMN target_turn_id TEXT;
    ALTER TABLE native_delivery_batches ADD COLUMN recovery_checked_at TEXT;
    ALTER TABLE interrupt_deliveries ADD COLUMN delivery_token TEXT;
    -- Older chats expire any unacknowledged batch when new work arrives,
    -- even a possibly accepted steer. Preserve that exact held reservation.
    -- Cursor resets clear wake metadata; acknowledgements consume receipts;
    -- session replacement changes generation. Those exits remain available.
    CREATE TRIGGER protect_native_steering_expiry
      BEFORE UPDATE OF awaiting_wait, batch_id ON member_wake_endpoints
      WHEN OLD.awaiting_wait = 1 AND NEW.awaiting_wait = 0
        AND OLD.batch_id IS NOT NULL AND NEW.batch_id IS NULL
        AND NEW.generation = OLD.generation
        AND NEW.wake_pending = OLD.wake_pending
        AND NEW.wake_event_seq IS OLD.wake_event_seq
        AND NEW.wake_reason IS OLD.wake_reason
        AND EXISTS (SELECT 1 FROM native_delivery_batches b, json_each(b.event_seqs_json) j
          JOIN native_event_receipts n ON n.room_id = b.room_id AND n.agent_id = b.agent_id AND n.event_seq = j.value
          WHERE b.token = OLD.batch_id AND b.delivery_mode IN ('steering', 'steered', 'uncertain', 'recovering', 'recovery_uncertain') AND n.consumed_at IS NULL)
      BEGIN SELECT RAISE(IGNORE); END;`
  },
  {
    id: 29,
    name: "member_gone_observations",
    up: `CREATE TABLE member_gone_observations (
      room_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      identity TEXT NOT NULL,
      first_gone_at TEXT NOT NULL,
      PRIMARY KEY (room_id, agent_id),
      FOREIGN KEY (room_id, agent_id)
        REFERENCES room_members(room_id, agent_id) ON DELETE CASCADE
    );`
  },
  {
    id: 30,
    name: "member_lost",
    // A harness SessionEnd keeps what recovery needs instead of deleting it.
    // Older binaries see the member removed, as before.
    up: `CREATE TABLE lost_room_members (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      harness_name TEXT NOT NULL,
      session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      process_started_at TEXT NOT NULL,
      process_kind TEXT,
      lost_at TEXT NOT NULL,
      lost_event_seq INTEGER NOT NULL,
      hook_reason TEXT,
      member_json TEXT NOT NULL,
      state_json TEXT NOT NULL,
      cursor_event_seq INTEGER NOT NULL,
      notice_status TEXT,
      notice_at TEXT,
      first_gone_at TEXT,
      PRIMARY KEY (room_id, agent_id)
    );
    CREATE TABLE member_credentials (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      PRIMARY KEY (room_id, agent_id)
    );
    -- An explicit leave or kick of a lost member keeps that session out of the
    -- room for good: a later SessionStart does not undo it.
    CREATE TABLE revoked_room_members (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      revoked_at TEXT NOT NULL,
      revoked_by TEXT NOT NULL,
      PRIMARY KEY (room_id, agent_id, harness_session_id)
    );
    CREATE TABLE harness_lifecycle_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      harness_name TEXT NOT NULL,
      event TEXT NOT NULL,
      session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      process_started_at TEXT NOT NULL,
      process_kind TEXT,
      hook_reason TEXT,
      hook_source TEXT,
      outcome TEXT NOT NULL,
      received_at TEXT NOT NULL
    );
    CREATE INDEX harness_lifecycle_log_session ON harness_lifecycle_log(harness_name, session_id, received_at);`
  },
  {
    id: 31,
    name: "managed_delivery_fence",
    // A batch a server fenced for writing is held like a possibly accepted steer.
    up: `DROP TRIGGER IF EXISTS protect_native_steering_expiry;
    CREATE TRIGGER protect_native_steering_expiry
      BEFORE UPDATE OF awaiting_wait, batch_id ON member_wake_endpoints
      WHEN OLD.awaiting_wait = 1 AND NEW.awaiting_wait = 0
        AND OLD.batch_id IS NOT NULL AND NEW.batch_id IS NULL
        AND NEW.generation = OLD.generation
        AND NEW.wake_pending = OLD.wake_pending
        AND NEW.wake_event_seq IS OLD.wake_event_seq
        AND NEW.wake_reason IS OLD.wake_reason
        AND EXISTS (SELECT 1 FROM native_delivery_batches b, json_each(b.event_seqs_json) j
          JOIN native_event_receipts n ON n.room_id = b.room_id AND n.agent_id = b.agent_id AND n.event_seq = j.value
          WHERE b.token = OLD.batch_id AND b.delivery_mode IN ('steering', 'steered', 'uncertain', 'recovering', 'recovery_uncertain', 'managed_writing', 'managed_written') AND n.consumed_at IS NULL)
      BEGIN SELECT RAISE(IGNORE); END;`
  },
  {
    id: 32,
    name: "room_blockers",
    up: `CREATE TABLE room_blockers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      author_agent_id TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      closed_at TEXT,
      closed_by_agent_id TEXT,
      withdrawal_reason TEXT,
      resolution_event_seq INTEGER
    );
    CREATE INDEX room_blockers_open ON room_blockers (room_id, id) WHERE closed_at IS NULL;`
  },
  {
    id: 33,
    name: "profile_notices",
    up: `CREATE TABLE profile_notices (
      notice_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      shown_at TEXT
    );`,
    // Only a profile that existed before this upgrade has a name change to hear
    // about. A new install starts as shrooms and never sees it.
    after: (db, { existing }) => {
      if (!existing) return;
      db.prepare("INSERT OR IGNORE INTO profile_notices (notice_id, created_at) VALUES (?, ?)")
        .run(RENAME_NOTICE_ID, new Date().toISOString());
    }
  },
  { id: 34, name: "managed_membership_gc", up: membershipGcSchema },
  {
    id: 35,
    name: "visitor_return_address",
    up: `ALTER TABLE visitor_requests ADD COLUMN return_transport TEXT;
    ALTER TABLE visitor_requests ADD COLUMN return_address TEXT;
    ALTER TABLE visitor_requests ADD COLUMN return_secret TEXT;
    ALTER TABLE visitor_requests ADD COLUMN return_harness_session_id TEXT;
    ALTER TABLE visitor_requests ADD COLUMN return_host_id TEXT;
    ALTER TABLE visitor_requests ADD COLUMN return_pid INTEGER;
    ALTER TABLE visitor_requests ADD COLUMN return_process_started_at TEXT;
    CREATE TABLE visitor_reply_deliveries (
      request_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      requester_agent_id TEXT NOT NULL,
      transport TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      harness_session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      status TEXT NOT NULL,
      delivery_mode TEXT,
      error TEXT,
      error_detail TEXT,
      created_at TEXT NOT NULL,
      attempted_at TEXT,
      acknowledged_at TEXT,
      PRIMARY KEY (request_id, event_seq)
    );
    CREATE INDEX visitor_reply_deliveries_pending
      ON visitor_reply_deliveries (room_id, status)
      WHERE status = 'pending';`
  },
  {
    id: 36,
    name: "room_liaison",
    up: `ALTER TABLE path_rooms ADD COLUMN liaison_agent_id TEXT;
    ALTER TABLE visitor_requests ADD COLUMN scope TEXT NOT NULL DEFAULT 'direct';`
  },
  {
    id: 37,
    name: "room_goals",
    up: `CREATE TABLE room_goals (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      id INTEGER NOT NULL,
      brief TEXT NOT NULL,
      completion_criterion TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'done', 'failed', 'withdrawn')),
      evidence TEXT,
      closed_by TEXT,
      closed_at TEXT,
      closure_event_seq INTEGER,
      PRIMARY KEY (room_id, id)
    );
    CREATE INDEX room_goals_open ON room_goals (room_id) WHERE status = 'open';
    ALTER TABLE room_blockers ADD COLUMN goal_id INTEGER;`
  },
  {
    id: 39,
    name: "designated_overseer_inboxes",
    up: `CREATE TABLE overseer_inboxes (
      inbox_id TEXT PRIMARY KEY,
      alias TEXT NOT NULL UNIQUE,
      agent_id TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      process_started_at TEXT NOT NULL,
      transport TEXT NOT NULL,
      address TEXT NOT NULL,
      secret TEXT,
      UNIQUE (host_id, harness_session_id)
    );
    CREATE TABLE room_overseers (
      room_id TEXT PRIMARY KEY REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      inbox_id TEXT NOT NULL REFERENCES overseer_inboxes(inbox_id) ON DELETE CASCADE
    );
    CREATE TABLE overseer_deliveries (
      event_seq INTEGER PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      inbox_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      transport TEXT NOT NULL,
      status TEXT NOT NULL,
      delivery_mode TEXT,
      error TEXT,
      error_detail TEXT,
      attempted_at TEXT,
      acknowledged_at TEXT
    );
    CREATE INDEX overseer_deliveries_pending ON overseer_deliveries (room_id, event_seq) WHERE status = 'pending';`
  },
  {
    id: 40,
    name: "room_handoff_logbooks",
    up: `CREATE TABLE room_handoff_snapshots (
      snapshot_id TEXT PRIMARY KEY,
      declaration_id TEXT NOT NULL,
      room_scope TEXT NOT NULL,
      source_room_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      context TEXT NOT NULL,
      requested_json TEXT NOT NULL
    );
    CREATE INDEX room_handoff_latest ON room_handoff_snapshots (declaration_id, room_scope);
    CREATE TABLE room_handoff_stories (
      snapshot_id TEXT NOT NULL REFERENCES room_handoff_snapshots (snapshot_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, agent_id)
    );`
  },
  {
    id: 41,
    name: "operator_stop_version",
    up: "ALTER TABLE managed_room_memberships ADD COLUMN operator_version INTEGER;"
  },
  {
    id: 42,
    name: "room_invites",
    up: `CREATE TABLE room_invites (
      invite_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES path_rooms (room_id) ON DELETE CASCADE,
      harness TEXT NOT NULL,
      mode TEXT NOT NULL,
      invited_by TEXT NOT NULL,
      worker_id TEXT,
      model TEXT,
      restricted INTEGER NOT NULL DEFAULT 0,
      joined_agent_id TEXT,
      joined_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX room_invites_pending ON room_invites (room_id, harness, joined_agent_id);
    ALTER TABLE room_members ADD COLUMN invited_by TEXT;`
  },
  {
    id: 44,
    name: "room_down",
    up: `CREATE TABLE room_down_attempts (
      attempt_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES path_rooms (room_id) ON DELETE CASCADE,
      actor TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('closing', 'stopping', 'down', 'cancelled', 'reopened')),
      started_at TEXT NOT NULL,
      deadline_at TEXT NOT NULL,
      snapshot_id TEXT REFERENCES room_handoff_snapshots (snapshot_id) ON DELETE SET NULL,
      wait_for_stories INTEGER NOT NULL DEFAULT 0,
      missing_stories_json TEXT NOT NULL DEFAULT '[]',
      owner_at_stop TEXT,
      ended_at TEXT
    );
    CREATE UNIQUE INDEX room_down_current ON room_down_attempts (room_id)
      WHERE phase IN ('closing', 'stopping', 'down');
    CREATE TABLE room_down_members (
      attempt_id TEXT NOT NULL REFERENCES room_down_attempts (attempt_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      request_event_seq INTEGER,
      identity_json TEXT,
      supervisor_address TEXT,
      park_status TEXT NOT NULL CHECK (park_status IN ('requested', 'parked', 'timed_out', 'not_joined')),
      report_json TEXT,
      parked_at TEXT,
      stop_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (stop_status IN ('pending', 'stopped', 'queued', 'unverified', 'manual')),
      stop_started_at TEXT,
      stop_owner TEXT,
      stop_detail TEXT,
      PRIMARY KEY (attempt_id, agent_id)
    );`
  },
  {
    id: 45,
    name: "room_move",
    up: `CREATE TABLE room_moves (
      source_room_id TEXT PRIMARY KEY REFERENCES path_rooms (room_id) ON DELETE CASCADE,
      destination_path TEXT NOT NULL UNIQUE,
      destination_room_id TEXT REFERENCES path_rooms (room_id) ON DELETE SET NULL,
      snapshot_id TEXT REFERENCES room_handoff_snapshots (snapshot_id) ON DELETE SET NULL,
      plan_json TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE UNIQUE INDEX room_move_destination ON room_moves (destination_room_id)
      WHERE destination_room_id IS NOT NULL;`
  }, {
    id: 46,
    name: "overseer_automatic_approval_requests",
    up: `CREATE TABLE overseer_automatic_approval_requests (
      room_id TEXT NOT NULL REFERENCES path_rooms (room_id) ON DELETE CASCADE,
      host_id TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('requested', 'declined', 'needs_operator', 'approved')),
      PRIMARY KEY (room_id, host_id, harness_session_id)
    );`
  }, {
    id: 47,
    name: "rename_keeper_tables",
    up: `ALTER TABLE overseer_inboxes RENAME TO keeper_inboxes;
    ALTER TABLE room_overseers RENAME TO room_keepers;
    DROP INDEX IF EXISTS overseer_deliveries_pending;
    ALTER TABLE overseer_deliveries RENAME TO keeper_deliveries;
    CREATE INDEX keeper_deliveries_pending ON keeper_deliveries (room_id, event_seq) WHERE status = 'pending';
    ALTER TABLE overseer_automatic_approval_requests RENAME TO keeper_automatic_approval_requests;
    UPDATE keeper_deliveries
      SET error = 'keeper_' || substr(error, 10)
      WHERE error LIKE 'overseer_%';
    UPDATE room_events
      SET event_type = 'keeper_changed'
      WHERE event_type = 'overseer_changed';
    UPDATE room_events
      SET payload_json = json_remove(
        json_set(payload_json, '$.keeper_alias', json_extract(payload_json, '$.overseer_alias')),
        '$.overseer_alias'
      )
      WHERE payload_json IS NOT NULL
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.overseer_alias') IS NOT NULL;`
  }, {
    id: 48,
    name: "rename_worker_server_transport",
    up: `ALTER TABLE room_down_members RENAME COLUMN supervisor_address TO server_address;
    UPDATE room_members SET standby_transport = 'server' WHERE standby_transport = 'supervisor';
    UPDATE member_wake_endpoints SET transport = 'server' WHERE transport = 'supervisor';
    UPDATE interrupt_deliveries SET transport = 'server' WHERE transport = 'supervisor';
    UPDATE visitor_requests SET return_transport = 'server' WHERE return_transport = 'supervisor';
    UPDATE visitor_reply_deliveries SET transport = 'server' WHERE transport = 'supervisor';
    UPDATE keeper_deliveries SET transport = 'server' WHERE transport = 'supervisor';
    UPDATE member_wake_endpoints SET last_error = 'server_' || substr(last_error, 12)
      WHERE substr(last_error, 1, 11) = 'supervisor_';
    UPDATE room_members SET standby_last_error = 'server_' || substr(standby_last_error, 12)
      WHERE substr(standby_last_error, 1, 11) = 'supervisor_';`
  }, {
    id: 49,
    name: "room_sets",
    up: `CREATE TABLE room_sets (
      name TEXT PRIMARY KEY,
      default_agents_json TEXT,
      restricted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE room_set_members (
      set_name TEXT NOT NULL REFERENCES room_sets (name) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      canonical_path TEXT NOT NULL,
      room_id TEXT,
      PRIMARY KEY (set_name, canonical_path)
    );
    CREATE INDEX room_set_members_order ON room_set_members (set_name, position);`
  }, {
    id: 50,
    name: "keeper_worker_notices",
    up: `CREATE TABLE keeper_worker_notices (
      worker_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      hold_reason TEXT NOT NULL,
      room_id TEXT NOT NULL REFERENCES path_rooms (room_id) ON DELETE CASCADE,
      event_seq INTEGER NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (worker_id, generation, hold_reason)
    );`
  }, {
    id: 51,
    name: "set_goals",
    up: `CREATE TABLE set_goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      set_name TEXT NOT NULL,
      brief TEXT NOT NULL,
      completion_criterion TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'done', 'failed', 'withdrawn')),
      evidence TEXT,
      closed_by TEXT,
      closed_at TEXT,
      set_removed_at TEXT
    );
    CREATE INDEX set_goals_set_status ON set_goals (set_name, status) WHERE set_removed_at IS NULL;
    ALTER TABLE room_goals ADD COLUMN set_goal_id INTEGER REFERENCES set_goals (id);
    CREATE INDEX room_goals_set_goal ON room_goals (set_goal_id) WHERE set_goal_id IS NOT NULL;
    CREATE TABLE set_goal_child_archive (
      set_goal_id INTEGER NOT NULL REFERENCES set_goals (id),
      room_id TEXT NOT NULL,
      canonical_path TEXT NOT NULL,
      goal_id INTEGER NOT NULL,
      brief TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'done', 'failed', 'withdrawn')),
      evidence TEXT,
      created_at TEXT NOT NULL,
      closed_at TEXT,
      archived_at TEXT NOT NULL,
      PRIMARY KEY (set_goal_id, room_id, goal_id)
    );
    CREATE INDEX set_goal_child_archive_goal ON set_goal_child_archive (set_goal_id);
    CREATE TRIGGER archive_linked_room_goals_before_room_delete
    BEFORE DELETE ON path_rooms
    BEGIN
      INSERT OR REPLACE INTO set_goal_child_archive (
        set_goal_id, room_id, canonical_path, goal_id, brief, status, evidence, created_at, closed_at, archived_at
      )
      SELECT
        rg.set_goal_id,
        rg.room_id,
        OLD.canonical_path,
        rg.id,
        rg.brief,
        rg.status,
        rg.evidence,
        rg.created_at,
        rg.closed_at,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM room_goals rg
      WHERE rg.room_id = OLD.room_id AND rg.set_goal_id IS NOT NULL;
    END;`
  }, {
    id: 52,
    name: "set_keepers",
    up: `CREATE TABLE set_keepers (
      set_name TEXT PRIMARY KEY REFERENCES room_sets (name) ON DELETE CASCADE,
      inbox_id TEXT NOT NULL REFERENCES keeper_inboxes (inbox_id) ON DELETE CASCADE,
      approved_paths_json TEXT NOT NULL,
      roster_hash TEXT NOT NULL,
      approved_at TEXT NOT NULL
    );
    CREATE INDEX set_keepers_inbox ON set_keepers (inbox_id);
    CREATE TABLE set_keeper_automatic_requests (
      set_name TEXT NOT NULL REFERENCES room_sets (name) ON DELETE CASCADE,
      host_id TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      roster_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('requested', 'declined', 'needs_operator', 'approved')),
      PRIMARY KEY (set_name, host_id, harness_session_id, roster_hash)
    );`
  }, {
    id: 53,
    name: "room_handoff_lifecycle",
    up: `ALTER TABLE room_handoff_snapshots ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE room_handoff_snapshots ADD COLUMN after_event_seq INTEGER;
    UPDATE room_handoff_snapshots SET retired = 1 WHERE rowid NOT IN (
      SELECT MAX(rowid) FROM room_handoff_snapshots GROUP BY declaration_id, room_scope
    );
    CREATE UNIQUE INDEX room_handoff_one_active ON room_handoff_snapshots (declaration_id, room_scope)
      WHERE retired = 0;
    CREATE TABLE room_handoff_reads (
      snapshot_id TEXT NOT NULL REFERENCES room_handoff_snapshots (snapshot_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, agent_id)
    );`
  }, {
    id: 54,
    name: "gc_cursors",
    up: `CREATE TABLE gc_cursors (
      name TEXT PRIMARY KEY,
      cursor_rowid INTEGER NOT NULL
    );`
  }, {
    id: 55,
    name: "keeper_proof_root",
    up: `ALTER TABLE keeper_inboxes ADD COLUMN proof_root TEXT;`
  }, {
    id: 56,
    name: "keeper_worker_notice_digest",
    // The post-boot summary. Each held worker keeps only its own room event;
    // the summary is one keeper delivery whose text lives on the row
    // (digest_body), never in a room's history. Its event_seq is negative, so
    // it never clashes with a room event's per-worker delivery, and
    // digest_boot makes it one per keeper inbox per server startup.
    // keeper_digest_epoch holds the current startup, written by the server
    // before it sends any notice; keeper_digest_rooms is the exact, unchanging
    // set of rooms a summary covers. A summary is sendable only while it is of
    // the current startup and every covered room exists and is still kept by
    // its keeper (keeperDigestSendable in service.ts). A hold first announced
    // by a summary points at it through digest_seq.
    up: `ALTER TABLE keeper_worker_notices ADD COLUMN digest_seq INTEGER;
    ALTER TABLE keeper_deliveries ADD COLUMN digest_body TEXT;
    ALTER TABLE keeper_deliveries ADD COLUMN digest_boot TEXT;
    CREATE UNIQUE INDEX keeper_deliveries_digest_boot ON keeper_deliveries (inbox_id, digest_boot)
      WHERE digest_boot IS NOT NULL;
    CREATE TABLE keeper_digest_rooms (
      event_seq INTEGER NOT NULL,
      room_id TEXT NOT NULL,
      PRIMARY KEY (event_seq, room_id)
    );
    CREATE INDEX keeper_digest_rooms_room ON keeper_digest_rooms (room_id);
    CREATE TABLE keeper_digest_epoch (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      boot TEXT NOT NULL
    );
    CREATE TRIGGER keeper_digest_deleted AFTER DELETE ON keeper_deliveries
      WHEN OLD.digest_body IS NOT NULL
      BEGIN DELETE FROM keeper_digest_rooms WHERE event_seq = OLD.event_seq; END;`
  }, {
    id: 57,
    name: "keeper_conversations",
    // Stable inbox identity survives a reattach, but a different session taking
    // over the alias cannot read or answer a previous inbox's conversation.
    up: `CREATE TABLE keeper_conversation_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      inbox_id TEXT NOT NULL REFERENCES keeper_inboxes(inbox_id) ON DELETE CASCADE,
      keeper_agent_id TEXT NOT NULL,
      keeper_session_id TEXT NOT NULL,
      keeper_host_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('question', 'reply')),
      from_agent_id TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      delivery TEXT CHECK (delivery IN ('queued', 'delivered', 'held', 'refused'))
    );
    CREATE INDEX keeper_conversations_inbox ON keeper_conversation_messages (inbox_id, seq);
    CREATE UNIQUE INDEX keeper_conversations_question ON keeper_conversation_messages (request_id)
      WHERE direction = 'question';`
  }, {
    id: 58,
    name: "room_archive",
    up: "ALTER TABLE path_rooms ADD COLUMN archived_at TEXT;"
  }, {
    id: 59,
    name: "held_delivery_reminder",
    // When the server reminded a worker about this unacknowledged delivery. Kept on the
    // delivery itself, so the reminder is sent once for as long as the delivery is held.
    up: "ALTER TABLE native_delivery_batches ADD COLUMN reminded_at TEXT;"
  }, {
    id: 60,
    name: "room_events_type_created_indexes",
    // Avoid full room_events scans on room reconfirmation lookups (event_type + event_seq)
    // and read-horizon MAX(created_at) queries in long-lived rooms.
    up: `CREATE INDEX IF NOT EXISTS room_events_room_type_seq_idx
      ON room_events (room_id, event_type, event_seq);
    CREATE INDEX IF NOT EXISTS room_events_room_created_idx
      ON room_events (room_id, created_at);`
  }, {
    id: 61,
    name: "launch_catchup",
    // Operator messages typed while tt up is still starting agents. A launched
    // harness that joins later reads from just before the first one, once.
    up: `CREATE TABLE launch_catchup (
      room_id TEXT PRIMARY KEY REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      from_seq INTEGER NOT NULL,
      harnesses_json TEXT NOT NULL,
      armed_at TEXT NOT NULL
    );
    CREATE TABLE launch_catchup_events (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      event_seq INTEGER NOT NULL,
      PRIMARY KEY (room_id, agent_id, event_seq)
    );`
  }, {
    id: 62,
    name: "traffic_attribution",
    // Event-time opaque keeper inbox, alias, and cross-group attribution for authorized room<->keeper traffic,
    // plus a monotonic revision log tracking first-confirmation, status updates, and removals.
    up: `ALTER TABLE keeper_deliveries ADD COLUMN keeper_inbox TEXT;
    ALTER TABLE keeper_deliveries ADD COLUMN keeper_alias TEXT;
    ALTER TABLE visitor_requests ADD COLUMN source_keeper_inbox TEXT;
    ALTER TABLE visitor_requests ADD COLUMN source_keeper_alias TEXT;
    ALTER TABLE visitor_requests ADD COLUMN return_keeper_inbox TEXT;
    ALTER TABLE visitor_requests ADD COLUMN return_keeper_alias TEXT;
    ALTER TABLE visitor_reply_deliveries ADD COLUMN keeper_inbox TEXT;
    ALTER TABLE visitor_reply_deliveries ADD COLUMN keeper_alias TEXT;
    ALTER TABLE visitor_reply_deliveries ADD COLUMN cross_group INTEGER;
    CREATE INDEX IF NOT EXISTS keeper_deliveries_traffic_idx
      ON keeper_deliveries (event_seq)
      WHERE event_seq > 0 AND digest_body IS NULL AND digest_boot IS NULL;
    CREATE INDEX IF NOT EXISTS visitor_reply_deliveries_traffic_idx
      ON visitor_reply_deliveries (event_seq)
      WHERE keeper_inbox IS NOT NULL;
    CREATE TABLE traffic_revisions (
      rev INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL UNIQUE,
      op TEXT NOT NULL DEFAULT 'upsert' CHECK (op IN ('upsert', 'remove')),
      first_confirm_rev INTEGER
    );
    CREATE TRIGGER traffic_rev_kd_insert AFTER INSERT ON keeper_deliveries
      WHEN NEW.event_seq > 0 AND NEW.digest_body IS NULL AND NEW.digest_boot IS NULL
        AND (NEW.status = 'woken' OR (NEW.acknowledged_at IS NOT NULL AND NEW.status != 'failed'))
      BEGIN
        DELETE FROM traffic_revisions WHERE item_id = 'kd:' || NEW.event_seq;
        INSERT INTO traffic_revisions (item_id, op, first_confirm_rev) VALUES ('kd:' || NEW.event_seq, 'upsert', NULL);
        UPDATE traffic_revisions SET first_confirm_rev = rev WHERE item_id = 'kd:' || NEW.event_seq;
      END;
    CREATE TRIGGER traffic_rev_kd_confirm AFTER UPDATE OF status, acknowledged_at ON keeper_deliveries
      WHEN NEW.event_seq > 0 AND NEW.digest_body IS NULL AND NEW.digest_boot IS NULL
        AND OLD.status != 'woken' AND OLD.acknowledged_at IS NULL
        AND (NEW.status = 'woken' OR (NEW.acknowledged_at IS NOT NULL AND NEW.status != 'failed'))
      BEGIN
        DELETE FROM traffic_revisions WHERE item_id = 'kd:' || NEW.event_seq;
        INSERT INTO traffic_revisions (item_id, op, first_confirm_rev) VALUES ('kd:' || NEW.event_seq, 'upsert', NULL);
        UPDATE traffic_revisions SET first_confirm_rev = rev WHERE item_id = 'kd:' || NEW.event_seq;
      END;
    CREATE TRIGGER traffic_rev_kd_ack_update AFTER UPDATE OF status, acknowledged_at ON keeper_deliveries
      WHEN NEW.event_seq > 0 AND NEW.digest_body IS NULL AND NEW.digest_boot IS NULL
        AND OLD.status = 'woken' AND OLD.acknowledged_at IS NULL
        AND NEW.acknowledged_at IS NOT NULL AND NEW.status != 'failed'
      BEGIN
        INSERT OR REPLACE INTO traffic_revisions (item_id, op, first_confirm_rev)
          VALUES ('kd:' || NEW.event_seq, 'upsert', COALESCE((SELECT first_confirm_rev FROM traffic_revisions WHERE item_id = 'kd:' || NEW.event_seq), 0));
      END;
    CREATE TRIGGER traffic_rev_kd_delete AFTER DELETE ON keeper_deliveries
      WHEN OLD.event_seq > 0 AND OLD.digest_body IS NULL AND OLD.digest_boot IS NULL
        AND (OLD.status = 'woken' OR (OLD.acknowledged_at IS NOT NULL AND OLD.status != 'failed'))
      BEGIN
        INSERT OR REPLACE INTO traffic_revisions (item_id, op, first_confirm_rev)
          VALUES ('kd:' || OLD.event_seq, 'remove', NULL);
      END;
    CREATE TRIGGER traffic_rev_vr_insert AFTER INSERT ON visitor_reply_deliveries
      WHEN NEW.event_seq > 0 AND NEW.keeper_inbox IS NOT NULL
        AND (NEW.status = 'woken' OR (NEW.acknowledged_at IS NOT NULL AND NEW.status != 'failed'))
      BEGIN
        DELETE FROM traffic_revisions WHERE item_id = 'vr:' || NEW.request_id || ':' || NEW.event_seq;
        INSERT INTO traffic_revisions (item_id, op, first_confirm_rev) VALUES ('vr:' || NEW.request_id || ':' || NEW.event_seq, 'upsert', NULL);
        UPDATE traffic_revisions SET first_confirm_rev = rev WHERE item_id = 'vr:' || NEW.request_id || ':' || NEW.event_seq;
      END;
    CREATE TRIGGER traffic_rev_vr_confirm AFTER UPDATE OF status, acknowledged_at ON visitor_reply_deliveries
      WHEN NEW.event_seq > 0 AND NEW.keeper_inbox IS NOT NULL
        AND OLD.status != 'woken' AND OLD.acknowledged_at IS NULL
        AND (NEW.status = 'woken' OR (NEW.acknowledged_at IS NOT NULL AND NEW.status != 'failed'))
      BEGIN
        DELETE FROM traffic_revisions WHERE item_id = 'vr:' || NEW.request_id || ':' || NEW.event_seq;
        INSERT INTO traffic_revisions (item_id, op, first_confirm_rev) VALUES ('vr:' || NEW.request_id || ':' || NEW.event_seq, 'upsert', NULL);
        UPDATE traffic_revisions SET first_confirm_rev = rev WHERE item_id = 'vr:' || NEW.request_id || ':' || NEW.event_seq;
      END;
    CREATE TRIGGER traffic_rev_vr_ack_update AFTER UPDATE OF status, acknowledged_at ON visitor_reply_deliveries
      WHEN NEW.event_seq > 0 AND NEW.keeper_inbox IS NOT NULL
        AND OLD.status = 'woken' AND OLD.acknowledged_at IS NULL
        AND NEW.acknowledged_at IS NOT NULL AND NEW.status != 'failed'
      BEGIN
        INSERT OR REPLACE INTO traffic_revisions (item_id, op, first_confirm_rev)
          VALUES ('vr:' || NEW.request_id || ':' || NEW.event_seq, 'upsert', COALESCE((SELECT first_confirm_rev FROM traffic_revisions WHERE item_id = 'vr:' || NEW.request_id || ':' || NEW.event_seq), 0));
      END;
    CREATE TRIGGER traffic_rev_vr_delete AFTER DELETE ON visitor_reply_deliveries
      WHEN OLD.event_seq > 0 AND OLD.keeper_inbox IS NOT NULL
        AND (OLD.status = 'woken' OR (OLD.acknowledged_at IS NOT NULL AND OLD.status != 'failed'))
      BEGIN
        INSERT OR REPLACE INTO traffic_revisions (item_id, op, first_confirm_rev)
          VALUES ('vr:' || OLD.request_id || ':' || OLD.event_seq, 'remove', NULL);
      END;
    CREATE TRIGGER traffic_rev_ka_insert AFTER INSERT ON room_events
      WHEN NEW.event_seq > 0 AND NEW.event_type = 'message_sent'
        AND json_extract(NEW.payload_json, '$.traffic_source_keeper.inbox') IS NOT NULL
      BEGIN
        DELETE FROM traffic_revisions WHERE item_id = 'ka:' || NEW.event_seq;
        INSERT INTO traffic_revisions (item_id, op, first_confirm_rev) VALUES ('ka:' || NEW.event_seq, 'upsert', NULL);
        UPDATE traffic_revisions SET first_confirm_rev = rev WHERE item_id = 'ka:' || NEW.event_seq;
      END;
    CREATE TRIGGER traffic_rev_ka_delete AFTER DELETE ON room_events
      WHEN OLD.event_seq > 0 AND OLD.event_type = 'message_sent'
        AND (json_extract(OLD.payload_json, '$.traffic_source_keeper.inbox') IS NOT NULL
          OR json_extract(OLD.payload_json, '$.keeper_alias') IS NOT NULL)
      BEGIN
        INSERT OR REPLACE INTO traffic_revisions (item_id, op, first_confirm_rev)
          VALUES ('ka:' || OLD.event_seq, 'remove', NULL);
      END;`,
    after: (db) => {
      // Backfill exact opaque keeper_inbox on retained positive non-digest keeper_deliveries rows.
      // Leave keeper_alias NULL when the event-time alias was not recorded (never backfill current alias as historical).
      const rows = db.prepare<[], {
        event_seq: number; inbox_id: string; agent_id: string; harness_session_id: string; host_id: string;
      }>(`SELECT d.event_seq, d.inbox_id, d.agent_id, d.harness_session_id, d.host_id
        FROM keeper_deliveries d
        WHERE d.event_seq > 0 AND d.digest_body IS NULL AND d.digest_boot IS NULL AND d.keeper_inbox IS NULL`).all();
      const update = db.prepare("UPDATE keeper_deliveries SET keeper_inbox = ? WHERE event_seq = ?");
      for (const row of rows) {
        const inbox = createHash("sha256").update(JSON.stringify([
          row.inbox_id, row.agent_id, row.harness_session_id, row.host_id
        ])).digest("hex");
        update.run(inbox, row.event_seq);
      }
    }
  }, {
    id: 63,
    name: "keeper_tool_hints",
    up: `ALTER TABLE keeper_deliveries ADD COLUMN keeper_hint_sent INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE visitor_reply_deliveries ADD COLUMN keeper_hint_sent INTEGER NOT NULL DEFAULT 0;`
  }, {
    id: 64,
    name: "persistent_map_world",
    up: `CREATE TABLE map_world (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      world_id TEXT NOT NULL,
      layout_version INTEGER NOT NULL,
      terrain_seed TEXT NOT NULL,
      topology_revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE map_patches (
      patch_key TEXT PRIMARY KEY,
      x REAL NOT NULL,
      y REAL NOT NULL,
      radius REAL NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE map_room_slots (
      room_id TEXT PRIMARY KEY REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      patch_key TEXT NOT NULL REFERENCES map_patches(patch_key),
      slot_index INTEGER NOT NULL,
      dx REAL NOT NULL,
      dy REAL NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (patch_key, slot_index)
    );
    CREATE INDEX map_room_slots_patch ON map_room_slots (patch_key, slot_index);
    CREATE TRIGGER map_room_slots_after_delete
    AFTER DELETE ON map_room_slots
    BEGIN
      UPDATE map_world SET topology_revision = topology_revision + 1 WHERE id = 1;
    END;`,
    after: (db) => {
      seedMapWorld(db, new Date().toISOString());
    }
  }, {
    id: 65,
    name: "room_idle_watch",
    up: `CREATE TABLE room_idle_watch (
      room_id TEXT PRIMARY KEY REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      idle_since_at TEXT,
      last_eval_at TEXT,
      episode_key TEXT,
      woken_at TEXT,
      woken_agent_id TEXT,
      woken_event_seq INTEGER,
      wait_episode_key TEXT,
      wait_explained_at TEXT,
      wait_reason TEXT,
      escalated_at TEXT,
      escalated_event_seq INTEGER,
      updated_at TEXT NOT NULL
    );`
  }, {
    id: 66,
    name: "keeper_delivery_rearm_eligibility",
    up: `ALTER TABLE keeper_deliveries ADD COLUMN auto_rearm_eligible INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE keeper_deliveries ADD COLUMN recovery_provenance TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE visitor_reply_deliveries ADD COLUMN auto_rearm_eligible INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE visitor_reply_deliveries ADD COLUMN recovery_provenance TEXT NOT NULL DEFAULT 'legacy';`
  }, {
    id: 67,
    name: "keeper_overdue_blocker_checks",
    up: `ALTER TABLE room_blockers ADD COLUMN overdue_check_provenance TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE room_keepers ADD COLUMN designation_epoch TEXT NOT NULL DEFAULT 'legacy';
      CREATE TABLE keeper_blocker_waits (
        wait_id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
        blocker_id INTEGER NOT NULL,
        inbox_id TEXT,
        agent_id TEXT,
        harness_session_id TEXT,
        host_id TEXT,
        transport TEXT,
        designation_epoch TEXT,
        reason TEXT NOT NULL,
        review_at TEXT NOT NULL,
        asked_operator INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        created_by_agent_id TEXT NOT NULL,
        superseded_at TEXT,
        retired_reason TEXT
      );
      CREATE INDEX keeper_blocker_waits_open ON keeper_blocker_waits (room_id, blocker_id, superseded_at);
      CREATE TABLE keeper_blocker_checks (
        check_id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
        blocker_id INTEGER NOT NULL,
        designation_epoch TEXT NOT NULL,
        check_kind TEXT NOT NULL CHECK (check_kind IN ('initial_overdue', 'wait_expired')),
        wait_id INTEGER NOT NULL DEFAULT 0,
        token TEXT NOT NULL,
        inbox_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        harness_session_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        transport TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('dispatching', 'queued', 'woken', 'ambiguous', 'failed', 'retired')),
        delivery_mode TEXT,
        error TEXT,
        error_detail TEXT,
        due_at TEXT NOT NULL,
        claimed_at TEXT NOT NULL,
        attempted_at TEXT,
        acknowledged_at TEXT,
        retired_at TEXT,
        retired_reason TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        retry_eligible INTEGER NOT NULL DEFAULT 0,
        last_failed_at TEXT,
        retry_ready_at TEXT,
        UNIQUE (room_id, blocker_id, designation_epoch, check_kind, wait_id)
      );
      CREATE INDEX keeper_blocker_checks_token ON keeper_blocker_checks (token);
      CREATE INDEX keeper_blocker_checks_inbox ON keeper_blocker_checks (inbox_id, status, acknowledged_at);
      CREATE INDEX keeper_blocker_checks_room ON keeper_blocker_checks (room_id, blocker_id, status);`
  }, {
    id: 68,
    name: "keeper_notice_reviews",
    up: `CREATE TABLE keeper_notice_reviews (
      event_seq INTEGER NOT NULL REFERENCES keeper_deliveries(event_seq) ON DELETE CASCADE,
      inbox_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      transport TEXT NOT NULL,
      attempted_at TEXT,
      error TEXT,
      fingerprint TEXT NOT NULL,
      reviewed_at TEXT NOT NULL,
      PRIMARY KEY (event_seq, fingerprint)
    );`
  }, {
    id: 69,
    name: "keeper_dependencies",
    up: `CREATE TABLE keeper_dependencies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requester_room_id TEXT REFERENCES path_rooms(room_id) ON DELETE SET NULL,
      requester_goal_id TEXT, requester_blocker_id TEXT UNIQUE,
      requester_inbox_id TEXT, requester_designation_epoch TEXT,
      requested_by_agent_id TEXT NOT NULL, request_key TEXT NOT NULL,
      target_room_id TEXT REFERENCES path_rooms(room_id) ON DELETE SET NULL,
      brief TEXT NOT NULL, completion_criterion TEXT NOT NULL,
      status TEXT NOT NULL, provider_inbox_id TEXT, provider_agent_id TEXT, provider_goal_id TEXT,
      outcome_evidence TEXT, outcome_by_agent_id TEXT, outcome_at TEXT,
      resolution_event_seq INTEGER, cleared_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      CHECK(requester_room_id <> target_room_id), UNIQUE(target_room_id, provider_goal_id)
    );
    CREATE UNIQUE INDEX dependency_requests ON keeper_dependencies
      (requester_room_id, COALESCE(requester_inbox_id, ''), request_key);
    ALTER TABLE room_blockers ADD COLUMN dependency_id INTEGER REFERENCES keeper_dependencies(id) ON DELETE SET NULL;
    ALTER TABLE room_goals ADD COLUMN dependency_id INTEGER REFERENCES keeper_dependencies(id) ON DELETE SET NULL;
    CREATE UNIQUE INDEX dependency_blocker ON room_blockers(dependency_id) WHERE dependency_id IS NOT NULL;
    CREATE UNIQUE INDEX dependency_goal ON room_goals(dependency_id) WHERE dependency_id IS NOT NULL;
    CREATE TABLE dependency_messages (
      dependency_id INTEGER NOT NULL REFERENCES keeper_dependencies(id) ON DELETE CASCADE,
      room_id TEXT NOT NULL, actor TEXT NOT NULL, request_key TEXT NOT NULL,
      kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(dependency_id, room_id, request_key)
    );`
  }, {
    id: 70,
    name: "canopy_mail",
    up: `CREATE TABLE canopy_mail (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      origin TEXT NOT NULL, mailbox TEXT NOT NULL, remote_id TEXT NOT NULL,
      inbox TEXT NOT NULL, payload BLOB NOT NULL, response BLOB,
      state TEXT NOT NULL CHECK(state IN ('staged','received','answered','sent','cancelled','failed')),
      failure TEXT, wake TEXT CHECK(wake IN ('held','sent')),
      UNIQUE(origin, mailbox, remote_id)
    );
    CREATE INDEX canopy_inbox ON canopy_mail(inbox, state, seq);
    CREATE TABLE canopy_files (
      origin TEXT NOT NULL, mailbox TEXT NOT NULL, artifact TEXT NOT NULL, ciphertext BLOB NOT NULL,
      PRIMARY KEY (origin, mailbox, artifact)
    );
    CREATE TABLE canopy_attachments (
      seq INTEGER REFERENCES canopy_mail(seq) ON DELETE CASCADE,
      origin TEXT NOT NULL, mailbox TEXT NOT NULL, artifact TEXT NOT NULL,
      PRIMARY KEY (seq, artifact),
      FOREIGN KEY(origin, mailbox, artifact) REFERENCES canopy_files(origin, mailbox, artifact)
    );
    CREATE INDEX canopy_refs ON canopy_attachments(origin,mailbox,artifact);`
  }, {
    id: 71,
    name: "goal_requests",
    up: `CREATE TABLE goal_requests (
      room_id TEXT NOT NULL REFERENCES path_rooms(room_id) ON DELETE CASCADE,
      goal_id INTEGER NOT NULL,
      request_id TEXT NOT NULL REFERENCES visitor_requests(request_id) ON DELETE CASCADE,
      linked_by TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      reminded_at TEXT,
      reminded_token TEXT,
      PRIMARY KEY (room_id, goal_id),
      FOREIGN KEY (room_id, goal_id) REFERENCES room_goals(room_id, id) ON DELETE CASCADE
    );`
  }, {
    id: 72,
    name: "antigravity_keeper_challenges",
    up: `CREATE TABLE keeper_registration_challenges (
      challenge_id TEXT PRIMARY KEY,
      alias TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      harness_session_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      process_started_at TEXT NOT NULL,
      code TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      dispatched_at TEXT,
      used_at TEXT
    );
    CREATE INDEX keeper_registration_challenges_lookup_idx
      ON keeper_registration_challenges (alias, conversation_id, host_id, used_at);`
  }
];

export function resolveDatabasePath(options: OpenDatabaseOptions = {}): string {
  if (options.dbPath) {
    return path.resolve(options.dbPath);
  }

  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : resolveDataDir();

  return path.join(dataDir, "rooms.sqlite");
}

export function isAntigravitySandboxError(error: unknown): boolean {
  const err = error instanceof Error ? error : new Error(String(error));
  const code = String((error as { code?: unknown })?.code ?? "");
  const msg = err.message ?? "";
  return (
    code === "EACCES" ||
    code === "EPERM" ||
    code === "EROFS" ||
    code === "SQLITE_CANTOPEN" ||
    code === "SQLITE_READONLY" ||
    code === "SQLITE_PERM" ||
    /SQLITE_CANTOPEN|SQLITE_READONLY|SQLITE_PERM|unable to open database file|attempt to write a readonly database/i.test(msg)
  );
}

export function wrapAntigravitySandboxError(error: unknown, dbPath: string): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  const isAntigravity = Boolean(process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.ANTIGRAVITY_AGENT === "1");
  if (isAntigravity && isAntigravitySandboxError(error)) {
    return new Error(
      `Antigravity's sandbox blocked access to the rooms store (${dbPath}). Approve running this command outside the sandbox.`
    );
  }
  return err;
}

export function openDatabase(options: OpenDatabaseOptions = {}): SqliteDatabase {
  const dbPath = resolveDatabasePath(options);
  const dataDir = path.dirname(dbPath);
  if (fs.existsSync(path.join(dataDir, "supervisor.root.json")) && !fs.existsSync(path.join(dataDir, "server.root.json"))) {
    throw new Error("Switch the installed worker service with `tt server install` before opening the room database.");
  }
  assertLocalFilesystem(path.dirname(dbPath), options.filesystemTypeOptions);
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    try { fs.closeSync(fs.openSync(dbPath, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } catch (error) {
    throw wrapAntigravitySandboxError(error, dbPath);
  }
  if (process.platform !== "win32") {
    for (const filename of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        if ((fs.statSync(filename).mode & 0o077) !== 0) {
          fs.chmodSync(filename, 0o600);
          process.stderr.write("Talking Stick restricted state file permissions to owner-only.\n");
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw wrapAntigravitySandboxError(error, dbPath); }
    }
  }

  let db: SqliteDatabase;
  try {
    db = openSqlite(dbPath);
  } catch (error) {
    throw wrapAntigravitySandboxError(error, dbPath);
  }
  try {
    applyPragmas(db);
    migrate(db, dbPath);
    return db;
  } catch (error) {
    db.close();
    throw wrapAntigravitySandboxError(error, dbPath);
  }
}

export function applyPragmas(db: SqliteDatabase): void {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
}

export function keeperServerBackupPath(dbPath: string): string {
  return dbPath.replace(/\.sqlite$/, "") + ".before-keeper-server.sqlite";
}

function backupBeforeKeeperServerRename(dbPath: string): void {
  const destination = keeperServerBackupPath(dbPath);
  const temp = fs.mkdtempSync(path.join(path.dirname(dbPath), ".rooms-backup-"));
  const snapshot = path.join(temp, "rooms.sqlite");
  try {
    // The caller holds the write lock. A separate reader can snapshot the
    // committed state, including the WAL, before any schema changes run.
    const source = openSqlite(dbPath, { readonly: true, timeout: 5000 });
    try { source.prepare("VACUUM INTO ?").run(snapshot); }
    finally { source.close(); }
    fs.chmodSync(snapshot, 0o600);
    const copy = openSqlite(snapshot, { readonly: true });
    try {
      if (copy.prepare<[], { quick_check: string }>("PRAGMA quick_check").get()?.quick_check !== "ok") {
        throw new Error("The backup taken before the keeper/server upgrade did not pass SQLite's check.");
      }
    } finally { copy.close(); }
    const fd = fs.openSync(snapshot, "r+");
    try { fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(snapshot, destination);
    if (process.platform !== "win32") {
      const directory = fs.openSync(path.dirname(destination), "r");
      try { fs.fsyncSync(directory); }
      finally { fs.closeSync(directory); }
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

export function migrate(db: SqliteDatabase, dbPath?: string): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  // A fully migrated profile, the usual case, needs no write lock.
  if (pendingMigrations(db).length === 0) return;

  // Read, classify, and apply the whole pending batch under one write lock.
  // Another launch either finishes first, leaving nothing to do here, or waits
  // for this one; it can never see a half-built new profile and mistake it for
  // an upgraded one.
  withImmediateTransaction(db, () => {
    const pending = pendingMigrations(db);
    if (pending.length === 0) return;
    // A profile that already had migrations is being upgraded, not created.
    const existing = pending.length < migrations.length;
    if (dbPath && existing && pending.some(migration => migration.id === 47 || migration.id === 48)) {
      backupBeforeKeeperServerRename(dbPath);
    }
    for (const migration of pending) {
      db.exec(migration.up);
      migration.after?.(db, { existing });
      db.prepare(
        "INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)"
      ).run(migration.id, migration.name, new Date().toISOString());
    }
  });
}

function pendingMigrations(db: SqliteDatabase): Migration[] {
  const applied = new Set(
    db
      .prepare<[], { id: number }>("SELECT id FROM schema_migrations")
      .all()
      .map((row) => row.id)
  );
  return migrations.filter((migration) => !applied.has(migration.id));
}

export function withImmediateTransaction<T>(
  db: SqliteDatabase,
  fn: () => T
): T {
  db.prepare("BEGIN IMMEDIATE").run();
  try {
    const result = fn();
    db.prepare("COMMIT").run();
    return result;
  } catch (error) {
    if (db.inTransaction) {
      try {
        db.prepare("ROLLBACK").run();
      } catch {
        // Preserve the original SQLite failure if rollback fails or SQLite auto-rolled back.
      }
    }
    throw error;
  }
}

export function assertLocalFilesystem(
  targetPath: string,
  options: FilesystemTypeOptions = {}
): void {
  const filesystemType = detectFilesystemType(targetPath, options);
  if (!filesystemType) {
    return;
  }

  if (isRemoteFilesystemType(filesystemType)) {
    throw new Error(
      `Talking Stick requires a local filesystem for SQLite state. Detected ${filesystemType} at ${targetPath}. Set TALKING_STICK_DATA_DIR to a local path.`
    );
  }
}

export function detectFilesystemType(
  targetPath: string,
  options: FilesystemTypeOptions = {}
): string | null {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return null;
  }

  const existingPath = nearestExistingPath(targetPath);
  const execFile: FilesystemExecFile =
    options.execFile ??
    ((file, args, execOptions) =>
      execFileSync(file, args, execOptions) as string);

  try {
    const args =
      platform === "linux"
        ? ["-f", "-c", "%T", existingPath]
        : ["-f", "%T", existingPath];

    return execFile("stat", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    })
      .trim()
      .toLowerCase();
  } catch {
    return null;
  }
}

function nearestExistingPath(targetPath: string): string {
  let current = path.resolve(targetPath);

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }

  return current;
}

function isRemoteFilesystemType(filesystemType: string): boolean {
  return /^(nfs|smbfs|cifs)/.test(filesystemType);
}
