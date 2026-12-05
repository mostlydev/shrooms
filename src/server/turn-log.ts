import fs from "node:fs";
import path from "node:path";
import type { TurnActivity } from "./adapter.js";

export const TURN_LOG_MAX_EVENTS = 2_000;
export const TURN_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const TURN_LOG_EVENT_BYTES = 16 * 1024;
const TRUNCATED = " … [truncated]";
const WORKER_NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export interface TurnLogEvent {
  seq: number;
  turn: number;
  at: string;
  kind: TurnActivity | "turn_started" | "turn_completed";
  tool?: string;
  text?: string;
}

interface TurnLogHeader {
  version: 1;
  turn: number;
  room_id: string | null;
  dropped: number;
  through: number;
  last_tool?: string;
}

export interface TurnLogSnapshot {
  header: TurnLogHeader;
  events: TurnLogEvent[];
}

export function removeWorkerTurnLog(stateDir: string, workerId: string): void {
  const file = workerTurnLogPath(stateDir, workerId);
  fs.rmSync(`${file}.tmp`, { force: true });
  fs.rmSync(file, { force: true });
}

export function workerTurnLogPath(stateDir: string, workerId: string): string {
  if (!WORKER_NAME.test(workerId)) throw new Error("Invalid worker name.");
  return path.join(stateDir, `turn-${workerId}.jsonl`);
}

function checkedOpen(file: string, flags: number): number {
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error("Turn log is not a private regular file.");
  const fd = fs.openSync(file, flags | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()))) {
      throw new Error("Turn log is not a private regular file.");
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

const row = (value: unknown): string => JSON.stringify(value) + "\n";
const bytes = (value: string): number => Buffer.byteLength(value);

/** A reader opens either the old or new file during compaction, never a mixture. */
export function readTurnLog(file: string): TurnLogSnapshot | null {
  let fd: number;
  try {
    fd = checkedOpen(file, fs.constants.O_RDONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size > TURN_LOG_MAX_BYTES) throw new Error("Turn log exceeds its size limit.");
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (!count) break;
      offset += count;
    }
    const lines = buffer.subarray(0, offset).toString("utf8").split("\n");
    lines.pop(); // A concurrent append or interrupted write may leave a partial last record.
    const header = JSON.parse(lines.shift() ?? "{}") as TurnLogHeader;
    if (header.version !== 1 || (header.room_id !== null && typeof header.room_id !== "string") || !Number.isSafeInteger(header.turn) || !Number.isSafeInteger(header.dropped) ||
        !Number.isSafeInteger(header.through) || lines.length > TURN_LOG_MAX_EVENTS) throw new Error("Invalid turn log.");
    const events = lines.map(line => {
      if (bytes(line) + 1 > TURN_LOG_EVENT_BYTES) throw new Error("Invalid turn log event.");
      const event = JSON.parse(line) as TurnLogEvent;
      if (!Number.isSafeInteger(event.seq) || !Number.isSafeInteger(event.turn) ||
          typeof event.kind !== "string" || typeof event.at !== "string" ||
          (event.text !== undefined && typeof event.text !== "string") ||
          (event.tool !== undefined && typeof event.tool !== "string")) throw new Error("Invalid turn log event.");
      return event;
    });
    return { header, events };
  } finally {
    fs.closeSync(fd);
  }
}

function boundedRow(event: TurnLogEvent): string {
  const text = event.text;
  const initial = { ...event, ...(text === undefined ? {} : { text: text.slice(0, TURN_LOG_EVENT_BYTES) }) };
  const line = row(initial);
  if (initial.text === text && bytes(line) <= TURN_LOG_EVENT_BYTES) return line;
  if (text === undefined) throw new Error("Invalid oversized turn log metadata.");
  // Count actual encoded JSON bytes, including escapes and the truncation marker.
  const prefix = Array.from(initial.text!);
  let low = 0;
  let high = prefix.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(row({ ...initial, text: prefix.slice(0, mid).join("") + TRUNCATED })) <= TURN_LOG_EVENT_BYTES) low = mid;
    else high = mid - 1;
  }
  return row({ ...initial, text: prefix.slice(0, low).join("") + TRUNCATED });
}

function replacePrivateFile(file: string, content: string): void {
  const temporary = `${file}.tmp`;
  fs.rmSync(temporary, { force: true });
  const fd = checkedOpen(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
  try {
    try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** The daemon is the single writer. Rotation and compaction use atomic replacement. */
export class TurnLog {
  private readonly header: TurnLogHeader;
  private readonly lines: Array<{ seq: number; turn: number; tool?: string; size: number; line: string }>;
  private totalBytes: number;
  private seq: number;

  constructor(private readonly file: string, at: string, roomId: string | null = null) {
    const previous = readTurnLog(file);
    const previousTurn = previous?.header.turn ?? 0;
    this.seq = previous?.events.at(-1)?.seq ?? previous?.header.through ?? 0;
    const sameRoom = previous?.header.room_id === roomId;
    this.header = { version: 1, turn: previousTurn + 1, room_id: roomId, dropped: sameRoom ? previous!.header.dropped : 0,
      through: sameRoom ? previous!.header.through : 0 };
    this.lines = (sameRoom ? previous!.events : []).filter(event => event.turn === previousTurn).map(event => {
      const line = row(event);
      return { seq: event.seq, turn: event.turn, tool: event.tool, size: bytes(line), line };
    });
    this.totalBytes = this.lines.reduce((sum, item) => sum + item.size, 0);
    this.add("turn_started", at, undefined, true);
  }

  append(kind: TurnLogEvent["kind"], at: string, data?: { tool?: string; text?: string }): void {
    this.add(kind, at, data, false);
  }

  private add(kind: TurnLogEvent["kind"], at: string, data: { tool?: string; text?: string } | undefined, replace: boolean): void {
    const tool = data?.tool?.slice(0, 160);
    const seq = ++this.seq;
    const line = boundedRow({ seq, turn: this.header.turn, kind, at, tool, text: data?.text });
    const size = bytes(line);
    this.lines.push({ seq, turn: this.header.turn, tool, size, line });
    this.totalBytes += size;
    const overflow = this.lines.length + Number(this.header.dropped > 0) > TURN_LOG_MAX_EVENTS ||
      this.totalBytes + bytes(row(this.header)) > TURN_LOG_MAX_BYTES;
    // Amortize replacement when a long turn stays at the cap.
    while (overflow && (this.lines.length > TURN_LOG_MAX_EVENTS - 32 ||
           this.totalBytes + bytes(row(this.header)) > TURN_LOG_MAX_BYTES - 64 * 1024)) {
      const first = this.lines.shift()!;
      this.totalBytes -= first.size;
      this.header.dropped++;
      this.header.through = first.seq;
      if (first.turn === this.header.turn && first.tool) this.header.last_tool = first.tool;
      replace = true;
    }
    if (replace) {
      replacePrivateFile(this.file, row(this.header) + this.lines.map(item => item.line).join(""));
    } else {
      const fd = checkedOpen(this.file, fs.constants.O_APPEND | fs.constants.O_WRONLY);
      try { fs.writeFileSync(fd, line); } finally { fs.closeSync(fd); }
    }
  }
}

export function lastTurnTool(log: TurnLogSnapshot | null): string | null {
  if (!log) return null;
  for (let i = log.events.length - 1; i >= 0; i--) {
    const event = log.events[i]!;
    if (event.turn !== log.header.turn) break;
    if (event.tool) return event.tool;
  }
  return log.header.last_tool ?? null;
}
