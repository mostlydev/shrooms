import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { resolveDatabasePath } from "../db.js";
import { TalkingStickService } from "../service.js";
import { openSqlite } from "../sqlite.js";
import { displayText, safeDetail } from "../server/approval-detail.js";
import type { ProcessLivenessReader } from "../server/daemon.js";
import { workerStateDirectory, type ServerRoot } from "../server/root.js";
import { serverPaths, systemProcessLiveness } from "../server/run.js";
import type { ControlRequestRow } from "../server/state.js";
import { readServerDaemonStatus, readServerWorkers } from "../server/snapshot.js";
import { ageMs, durationLabel } from "../server/worker-attention.js";
import { lastTurnTool, readTurnLog, workerTurnLogPath, type TurnLogEvent } from "../server/turn-log.js";
import { resolveCliIdentity } from "./identity.js";
import { printResult, shouldUseJson } from "./output.js";
import { hasOption, parseOptionalInteger, type ParsedCommand } from "./parser.js";
import { formatWorkerTurn } from "./worker-turn-format.js";

function authorizeTurnRead(root: ServerRoot, cwd: string, identity: ReturnType<typeof resolveCliIdentity>): string | null {
  if (identity.source === "human_cli_default") return null;
  const dbPath = resolveDatabasePath({ dataDir: root.dataDir });
  if (fs.statSync(dbPath, { throwIfNoEntry: false })) {
    const db = openSqlite(dbPath, { readonly: true, timeout: 500 });
    try {
      db.exec("BEGIN");
      const service = new TalkingStickService({ db, dataDir: root.dataDir });
      const roomId = service.verifiedWorkerRoom(cwd, identity.identity);
      if (roomId) return roomId;
    } finally {
      db.close();
    }
  }
  throw new Error("Only the operator or the worker room's designated keeper can read its turn log.");
}

function formatWatchEvent(event: TurnLogEvent): string {
  const label = [`#${event.seq}`, displayText(event.at), displayText(event.kind), event.tool && displayText(event.tool)]
    .filter(Boolean).join(" ");
  const lines = event.text?.split(/\r?\n/).map(line => `  ${displayText(line, 96 * 1024)}`) ?? [];
  return [label, ...lines].join("\n");
}

const execFileAsync = promisify(execFile);

async function sampleWorkerProcesses(pid: number | null, started: string | null,
  liveness: ProcessLivenessReader): Promise<Array<{ pid: number; parent_pid: number; cpu_percent: number }> | null> {
  if (pid === null || !started || process.platform === "win32" || liveness(pid, started) !== "alive") return null;
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,ppid=,pcpu="], {
      env: { ...process.env, LC_ALL: "C" }, timeout: 1000, maxBuffer: 512 * 1024
    });
    if (liveness(pid, started) !== "alive") return null;
    const all = stdout.trim().split("\n").flatMap(line => {
      const [id, parent, cpu] = line.trim().split(/\s+/).map(Number);
      return !id || parent === undefined || cpu === undefined || !Number.isFinite(cpu)
        ? [] : [{ pid: id, parent_pid: parent, cpu_percent: cpu }];
    });
    const owned = new Set([pid]);
    for (let i = 0; i < 100; i++) {
      const before = owned.size;
      for (const sample of all) if (owned.has(sample.parent_pid)) owned.add(sample.pid);
      if (before === owned.size) break;
    }
    return all.filter(sample => owned.has(sample.pid)).slice(0, 64);
  } catch {
    return null;
  }
}

export async function handleServerTurnCommand(parsed: ParsedCommand, root: ServerRoot,
  action: "watch" | "turn", options: { liveness?: ProcessLivenessReader; signal?: AbortSignal } = {}): Promise<void> {
  // Do not accept an override, and look through wrappers for a native harness
  // even when its normal environment markers were not exported.
  if (hasOption(parsed, "agent")) throw new Error(`tt server ${action} does not accept --agent.`);
  const identity = resolveCliIdentity(parsed, { ...process.env, TT_HARNESS_EXPORT: "1" });
  const worker = parsed.positionals[1]!;
  const file = workerTurnLogPath(workerStateDirectory(root), worker);
  const paths = serverPaths(root.dir);
  const db = openSqlite(paths.database, { readonly: true, timeout: 500 });
  const getWorker = () => db.prepare<[string], { spec_json: string }>("SELECT spec_json FROM workers WHERE worker_id = ?").get(worker);
  try {
    const first = getWorker();
    if (!first) throw new Error(`No worker named ${worker}.`);
    const authorize = (row: { spec_json: string }) => authorizeTurnRead(root, (JSON.parse(row.spec_json) as { cwd: string }).cwd, identity);
    const initialRoom = authorize(first);
    if (action === "turn") {
      const snapshot = readServerWorkers(db).find(item => item.worker_id === worker)!;
      const check = options.liveness ?? systemProcessLiveness();
      const running = readServerDaemonStatus(paths.lock, check) === "running";
      const active = running ? snapshot.generation?.turn : undefined;
      const log = readTurnLog(file);
      const lastTool = lastTurnTool(initialRoom === null || initialRoom === log?.header.room_id ? log : null);
      const steerColumns = db.prepare<[], { name: string }>("PRAGMA table_info(control_requests)").all();
      const steerReceipts = steerColumns.some(column => column.name === "delivery_mode")
        ? db.prepare<[string, string | null, string | null], Pick<ControlRequestRow,
            "request_id" | "state" | "outcome" | "delivery_mode" | "generation" | "native_turn_id" | "error">>(`SELECT
              request_id, state, outcome, delivery_mode, generation, native_turn_id, error FROM control_requests
              WHERE kind = 'steer' AND worker_id = ? AND (? IS NULL OR authorized_room_id = ?)
              ORDER BY created_at DESC, rowid DESC LIMIT 10`).all(worker, initialRoom, initialRoom).map(row => ({
            request_id: row.request_id,
            status: row.state === "pending" || row.state === "running" ? "queued" : row.outcome,
            how: row.delivery_mode, generation: row.generation, native_turn_id: row.native_turn_id, error: row.error
          }))
        : [];
      const now = new Date();
      const modelSilenceAt = running && active ? snapshot.model_silence_at ?? null : null;
      const result = {
        worker_id: worker,
        auto_interrupt_stalled: Boolean(snapshot.auto_interrupt_stalled),
        model_silence_at: modelSilenceAt,
        ...(modelSilenceAt && snapshot.model_silence_asleep_ms ? { model_silence_asleep_ms: snapshot.model_silence_asleep_ms } : {}),
        turn: active ? { ...active, age_ms: Math.max(0, now.getTime() - Date.parse(active.started_at)),
          last_event_age_ms: Math.max(0, now.getTime() - Date.parse(active.last_event_at)) } : null,
        last_tool: lastTool,
        queued_inputs: snapshot.queued_inputs,
        waiting_steers: snapshot.waiting_steers,
        steer_receipts: steerReceipts,
        processes: running && snapshot.generation?.ended_at === null
          ? await sampleWorkerProcesses(snapshot.generation.pid, snapshot.generation_process_started_at, check) : null
      };
      printResult(parsed, result, () => [
        `${worker} · ${active ? formatWorkerTurn(now, active) : "no active turn"}${modelSilenceAt ? ` · model silent ${durationLabel(ageMs(modelSilenceAt, now.getTime() - (snapshot.model_silence_asleep_ms ?? 0)))}` : ""}${snapshot.auto_interrupt_stalled ? " · auto-interrupt" : ""}`,
        lastTool ? `Last tool: ${displayText(lastTool)}` : "No tool recorded.",
        `${snapshot.queued_inputs} queued${snapshot.waiting_steers ? ` · ${snapshot.waiting_steers} steer waiting` : ""}`,
        ...steerReceipts.map(row => `Steer ${displayText(row.request_id, 80)} · ${row.status ?? "unknown"}` +
          (row.how ? ` · ${row.how.replaceAll("_", " ")}` : "") +
          (row.error ? ` · ${displayText(row.error, 80).replaceAll("_", " ")}` : "")),
        ...(result.processes ?? []).map(sample => `  pid ${sample.pid} · ${sample.cpu_percent}% CPU`)
      ].join("\n"));
      return;
    }

    let cursor = parseOptionalInteger(parsed, "since") ?? 0;
    if (!Number.isSafeInteger(cursor) || (hasOption(parsed, "since") && !/^\d+$/.test(String(parsed.options.get("since"))))) {
      throw new Error("--since requires a non-negative safe integer.");
    }
    const json = shouldUseJson(parsed);
    const stop = new AbortController();
    const abort = () => stop.abort();
    if (options.signal?.aborted) abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    try {
      let previousStamp: string | undefined;
      let previousRoom: string | null | undefined;
      while (!stop.signal.aborted) {
        const current = getWorker();
        if (!current) return;
        const roomId = authorize(current);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        const stamp = stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        const data = stamp !== previousStamp || roomId !== previousRoom ? readTurnLog(file) : null;
        const log = roomId === null || roomId === data?.header.room_id ? data : null;
        previousStamp = stamp;
        previousRoom = roomId;
        const lines: string[] = [];
        if (log && log.header.through > cursor) {
          const marker = { kind: "dropped", seq: log.header.through, count: log.header.dropped };
          lines.push(json ? JSON.stringify(marker) : `… dropped ${marker.count} events`);
          cursor = marker.seq;
        }
        for (const event of log?.events ?? []) {
          if (event.seq <= cursor) continue;
          lines.push(json ? safeDetail(JSON.stringify(event)) : formatWatchEvent(event));
          cursor = event.seq;
        }
        for (const line of lines) {
          if (stop.signal.aborted) return;
          if (!process.stdout.write(line + "\n")) await once(process.stdout, "drain", { signal: stop.signal });
        }
        await delay(400, undefined, { signal: stop.signal });
      }
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    }
  } finally {
    db.close();
  }
}
