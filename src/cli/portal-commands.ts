import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { resolveDataDir } from "../config.js";
import { PORTAL_API, readPortalProfile, readPortalSnapshot } from "../portal-model.js";
import { hasOption, parseOptionalInteger, parseWaitTimeout, type ParsedCommand } from "./parser.js";

const POLL_MS = 250;

/** A path, room override or selector keeps the existing room-scoped follower. */
export function isHostEventFollow(parsed: ParsedCommand): boolean {
  return parsed.name === "events" && hasOption(parsed, "all") && hasOption(parsed, "follow") &&
    hasOption(parsed, "json") && parsed.positionals.length === 0 &&
    !["in", "path", "wait", "from", "target", "event"].some(key => hasOption(parsed, key));
}

export function handlePortalSnapshot(parsed: ParsedCommand): void {
  if (parsed.positionals.length || !hasOption(parsed, "json")) {
    throw new Error("Usage: tt snapshot --json");
  }
  process.stdout.write(JSON.stringify(readPortalSnapshot(), null, 2) + "\n");
}

export async function followHostEvents(parsed: ParsedCommand): Promise<void> {
  const dataDir = resolveDataDir();
  const limit = parseOptionalInteger(parsed, "limit") ?? 100;
  const timeout = parseWaitTimeout(parsed);
  let cursor = parseOptionalInteger(parsed, "after") ??
    readPortalProfile(dataDir, service => service?.getHostEventCursor() ?? 0);
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new Error("Use a non-negative safe integer for --after and a batch size from 1 to 500 for --limit.");
  }
  if (timeout !== undefined && !Number.isSafeInteger(timeout)) throw new Error("Invalid --timeout.");
  let idleSince = Date.now();
  const stop = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const abort = () => stop.abort();
  for (const signal of signals) process.once(signal, abort);
  try {
    while (!stop.signal.aborted) {
      const events = readPortalProfile(dataDir, service => service?.getHostEvents({ after_event_seq: cursor, limit }) ?? []);
      for (const event of events) {
        if (stop.signal.aborted) break;
        const line = JSON.stringify({ api: PORTAL_API, rev: event.event_seq, event }) + "\n";
        if (!process.stdout.write(line)) await once(process.stdout, "drain", { signal: stop.signal });
        cursor = event.event_seq;
        idleSince = Date.now();
      }
      if (events.length === limit) continue;
      const remaining = timeout === undefined ? POLL_MS : Math.min(POLL_MS, timeout - (Date.now() - idleSince));
      if (remaining <= 0) break;
      await delay(remaining, undefined, { signal: stop.signal });
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    for (const signal of signals) process.off(signal, abort);
  }
}
