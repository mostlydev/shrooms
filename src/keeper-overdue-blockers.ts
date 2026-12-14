import type { SqliteDatabase } from "./sqlite.js";
import type { OverdueBlockerState, OverdueBlockerSummary } from "./types.js";

/** Default wall-clock delay from `blocker_added` before an unresolved blocker triggers one keeper recheck. */
export const DEFAULT_KEEPER_BLOCKER_CHECK_MS = 15 * 60_000;

/** Bounded retry cooldown after a proven pre-write overdue-check failure (no per-tick retry loop). */
export const DEFAULT_OVERDUE_CHECK_RETRY_COOLDOWN_MS = 15 * 60_000;

/** Hard attempt cap (1 initial + up to 2 bounded pre-write retries) per check key. */
export const MAX_OVERDUE_CHECK_PREWRITE_ATTEMPTS = 3;

/** Minimum explicit wait duration (1 minute). */
export const MIN_BLOCKER_WAIT_MS = 60_000;

/** Maximum explicit wait duration (7 days). */
export const MAX_BLOCKER_WAIT_MS = 7 * 24 * 60 * 60_000;

/** Maximum UTF-8 byte length of a private explicit-wait reason. */
export const MAX_BLOCKER_WAIT_REASON_BYTES = 1_000;

/** Maximum UTF-8 byte budget for a coalesced overdue-blocker check envelope. */
export const OVERDUE_BLOCKER_CHECK_MAX_BYTES = 8 * 1024;

export interface OverdueBlockerSchemaSupport {
  hasArchivedAtColumn: boolean;
  hasProvenanceColumn: boolean;
  hasDesignationEpochColumn: boolean;
  hasWaitsTable: boolean;
  hasChecksTable: boolean;
}

/** Read-only schema probe so pre-67 profiles stay readable without running migrations or writes. */
export function probeOverdueBlockerSchema(db: SqliteDatabase): OverdueBlockerSchemaSupport {
  const roomCols = new Set(
    db.prepare<[], { name: string }>("PRAGMA table_info(path_rooms)").all().map((c) => c.name)
  );
  const blockerCols = new Set(
    db.prepare<[], { name: string }>("PRAGMA table_info(room_blockers)").all().map((c) => c.name)
  );
  const keeperCols = new Set(
    db.prepare<[], { name: string }>("PRAGMA table_info(room_keepers)").all().map((c) => c.name)
  );
  const tables = new Set(
    db.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('keeper_blocker_waits', 'keeper_blocker_checks')"
    ).all().map((t) => t.name)
  );
  return {
    hasArchivedAtColumn: roomCols.has("archived_at"),
    hasProvenanceColumn: blockerCols.has("overdue_check_provenance"),
    hasDesignationEpochColumn: keeperCols.has("designation_epoch"),
    hasWaitsTable: tables.has("keeper_blocker_waits"),
    hasChecksTable: tables.has("keeper_blocker_checks")
  };
}

/**
 * Parse a finite future review deadline from either a relative duration (`15m`, `2h`, `1d`, `1h30m`)
 * or an ISO-8601 timestamp. Enforces finite bounds `[now + MIN_BLOCKER_WAIT_MS, now + MAX_BLOCKER_WAIT_MS]`.
 */
export function parseBlockerWaitUntil(raw: string, now: Date): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Specify a finite future review time with --until (e.g. 30m, 2h, 1d, or an ISO-8601 timestamp).");
  }
  const nowMs = now.getTime();
  let targetMs = NaN;

  // Compact relative duration such as "15m", "2h", "1d", "1h30m", "90s".
  const durationMatch = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(trimmed);
  if (durationMatch && (durationMatch[1] || durationMatch[2] || durationMatch[3] || durationMatch[4])) {
    const days = Number(durationMatch[1] ?? 0);
    const hours = Number(durationMatch[2] ?? 0);
    const minutes = Number(durationMatch[3] ?? 0);
    const seconds = Number(durationMatch[4] ?? 0);
    const deltaMs = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000;
    targetMs = nowMs + deltaMs;
  } else {
    // Require an explicit ISO-8601 date/time with timezone (Z or +/-HH:MM) to avoid ambiguous local strings.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
      throw new Error(
        `Invalid --until value "${trimmed}". Use a relative duration (e.g. 30m, 2h, 1d) or an ISO-8601 timestamp with timezone.`
      );
    }
    targetMs = Date.parse(trimmed);
  }

  if (!Number.isFinite(targetMs)) {
    throw new Error(`Invalid --until timestamp "${trimmed}".`);
  }
  const delta = targetMs - nowMs;
  if (delta < MIN_BLOCKER_WAIT_MS) {
    throw new Error("Explicit wait review time must be at least 1 minute in the future.");
  }
  if (delta > MAX_BLOCKER_WAIT_MS) {
    throw new Error("Explicit wait review time must be at most 7 days in the future.");
  }
  return new Date(targetMs).toISOString();
}

export function formatOverdueAge(ageMs: number): string {
  const clamped = Math.max(0, Math.floor(ageMs / 1_000));
  if (clamped < 60) return `${clamped}s`;
  const minutes = Math.floor(clamped / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 48) return remMinutes > 0 ? `${hours}h${remMinutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function describeOverdueBlockerState(
  state: OverdueBlockerState,
  options?: { review_at?: string | null; check_failed?: boolean }
): string {
  switch (state) {
    case "queued_unacked":
      return "queued / no ACK";
    case "acked_no_disposition":
      return options?.check_failed ? "ACK / no disposition · check wake failed/unproven" : "ACK / no disposition";
    case "waiting_for_operator":
      return options?.review_at ? `explicit wait until ${options.review_at}` : "explicit wait";
    case "no_keeper":
      return "no keeper designated";
    case "keeper_unreachable":
      return "keeper unreachable";
    case "wake_unavailable_or_unknown":
      return "wake failed/unproven";
    case "legacy_review":
      return "pre-upgrade open decision — manual review";
  }
}

export interface OverdueBlockerCheckEnvelopeEntry {
  room_id: string;
  room_name: string;
  blocker_id: string;
  age_ms: number;
  state: OverdueBlockerState;
  check_kind: "initial_overdue" | "wait_expired";
  wait_id: number;
}

/**
 * Compact current-state recheck envelope for one designated keeper.
 * Never replays the original `blocker_added` body text or original delivery token.
 */
export function formatOverdueBlockerCheckEnvelope(input: {
  token: string;
  entries: ReadonlyArray<OverdueBlockerCheckEnvelopeEntry>;
  maxBytes?: number;
}): string {
  const maxBytes = input.maxBytes ?? OVERDUE_BLOCKER_CHECK_MAX_BYTES;
  const count = input.entries.length;
  const header = [
    `[shrooms] overdue blocker check · ack: tt ack ${input.token}`,
    `${count} open ${count === 1 ? "decision needs" : "decisions need"} keeper follow-up (recheck only; acknowledging never resolves a blocker):`
  ];
  const footer = [
    "Check `tt keeper inbox --json` for all overdue blockers and `tt room brief <room> --json` for live state.",
    "Record an explicit wait with `tt blocker wait <B<N>> --until <duration> --asked-operator \"<reason>\" --in <room>` only after putting a real question to the operator.",
    "[/shrooms]"
  ];
  const size = (line: string) => Buffer.byteLength(line, "utf8") + 1;
  const footerBytes = footer.reduce((sum, line) => sum + size(line), 0);
  const lines = [...header];
  let used = header.reduce((sum, line) => sum + size(line), 0);

  for (let i = 0; i < input.entries.length; i += 1) {
    const entry = input.entries[i]!;
    const kindLabel = entry.check_kind === "wait_expired" ? "wait expired" : "overdue";
    const stateLabel = describeOverdueBlockerState(entry.state);
    const line = `- ${entry.room_name} (${entry.room_id}) · ${entry.blocker_id} · ${kindLabel} · open ${formatOverdueAge(entry.age_ms)} · ${stateLabel} · next: tt room brief ${entry.room_id} --json`;
    const remaining = input.entries.length - i - 1;
    const moreLine = remaining > 0 ? `- ... and ${remaining} more overdue ${remaining === 1 ? "blocker" : "blockers"} in tt keeper inbox --json` : "";
    const reserve = remaining > 0 ? size(moreLine) : 0;
    if (used + size(line) + reserve + footerBytes > maxBytes) {
      const hidden = input.entries.length - i;
      lines.push(`- ... and ${hidden} more overdue ${hidden === 1 ? "blocker" : "blockers"} in tt keeper inbox --json`);
      break;
    }
    lines.push(line);
    used += size(line);
  }

  lines.push(...footer);
  return lines.join("\n");
}

export function formatOverdueBlockerSummaryLine(item: OverdueBlockerSummary, includeRoom = false): string {
  const roomPrefix = includeRoom ? `${item.room_name} (${item.room_id}) · ` : "";
  const waitSuffix =
    item.explicit_wait && item.state === "waiting_for_operator" && item.explicit_wait.reason
      ? ` — ${item.explicit_wait.reason}`
      : "";
  return `${roomPrefix}${item.blocker_id} · open ${item.age_label} · ${item.state_label}${waitSuffix} · next: ${item.next_action}`;
}
