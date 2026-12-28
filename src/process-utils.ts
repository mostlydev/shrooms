import { execFile as execFileCallback, execFileSync } from "node:child_process";
import fs from "node:fs";

export interface ProcessSignaler {
  kill(pid: number, signal: NodeJS.Signals): void;
}

export interface ProcessInspection {
  pid: number;
  ppid: number | null;
  startTime: string | null;
  command: string | null;
}

export interface ProcessInspector {
  inspect(pid: number): ProcessInspection | null | undefined;
}

export interface AsyncProcessSnapshotInspector extends ProcessInspector {
  /** Asynchronously refreshes the process table snapshot without blocking the event loop. */
  refresh(): Promise<boolean>;
  /** True when the most recent refresh succeeded; false before first refresh or after timeout/error. */
  lastRefreshOk(): boolean;
}

export type AsyncExecFile = (
  file: string,
  args: readonly string[],
  options: {
    encoding: "utf8";
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    maxBuffer?: number;
    windowsHide?: boolean;
  }
) => Promise<string>;

export interface AsyncProcessSnapshotOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  execFileAsync?: AsyncExecFile;
  processExists?: (pid: number) => boolean;
}

export interface ExactProcessRef {
  pid: number | null | undefined;
  process_started_at: string | null | undefined;
}

export interface ProcessInspectorOptions {
  platform?: NodeJS.Platform;
  cacheTtlMs?: number;
  execFile?: (
    file: string,
    args: readonly string[],
    options: {
      encoding: "utf8";
      stdio: ["ignore", "pipe", "ignore"];
      env?: NodeJS.ProcessEnv;
    }
  ) => string;
  processExists?: (pid: number) => boolean;
  /** Windows: may this read spawn the snapshot probe? A writer passes false
   * inside its transaction and refreshes before BEGIN instead. */
  canRefresh?: () => boolean;
}

export function terminateKnownProcess(
  processRef: ExactProcessRef,
  options: {
    inspector: ProcessInspector;
    signaler?: ProcessSignaler;
    signal?: NodeJS.Signals;
  }
): boolean {
  if (
    processRef.pid === null ||
    processRef.pid === undefined ||
    processRef.process_started_at === null ||
    processRef.process_started_at === undefined ||
    processRef.process_started_at.trim() === ""
  ) {
    return false;
  }

  const inspection = options.inspector.inspect(processRef.pid);
  if (!inspection?.startTime) {
    return false;
  }

  if (inspection.startTime !== processRef.process_started_at) {
    return false;
  }

  try {
    (options.signaler ?? process).kill(
      processRef.pid,
      options.signal ?? "SIGTERM"
    );
    return true;
  } catch {
    return false;
  }
}

export function createSystemProcessInspector(
  options: ProcessInspectorOptions = {}
): ProcessInspector {
  if ((options.platform ?? process.platform) === "win32") {
    return createWindowsProcessInspector(options);
  }
  const cache = new Map<
    number,
    {
      checked_at_ms: number;
      inspection: ProcessInspection | null | undefined;
    }
  >();
  const cacheTtlMs = options.cacheTtlMs ?? 0;

  return {
    inspect(pid: number): ProcessInspection | null | undefined {
      if (!Number.isInteger(pid) || pid <= 0) {
        return undefined;
      }

      const nowMs = Date.now();
      const cached = cache.get(pid);
      if (cached && nowMs - cached.checked_at_ms < cacheTtlMs) {
        return cached.inspection;
      }

      const inspection = inspectSystemProcess(pid, options);
      cache.set(pid, {
        checked_at_ms: Date.now(),
        inspection
      });
      return inspection;
    }
  };
}

let hostBootId: string | null | undefined;

/** A well-formed boot id, or null: a damaged record is unknown, never another boot. */
export function parseHostBootId(value: unknown): string | null {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? id : null;
}

/**
 * An id the operating system gives each boot, or null where it names none. No
 * process outlives its boot, so a different id proves a recorded process is
 * gone even when its pid was reused or cannot be read. Linux and macOS keep it
 * through sleep and clock changes; Windows has no equivalent, so there the
 * exact process check decides alone.
 */
export function readHostBootId(options: {
  platform?: NodeJS.Platform;
  readFile?: (file: string) => string;
  execFile?: ProcessInspectorOptions["execFile"];
} = {}): string | null {
  const platform = options.platform ?? process.platform;
  try {
    const raw = platform === "linux"
      ? (options.readFile ?? ((file) => fs.readFileSync(file, "utf8")))("/proc/sys/kernel/random/boot_id")
      : platform === "darwin"
        ? (options.execFile ?? defaultExecFile)("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        : "";
    return parseHostBootId(raw);
  } catch {
    return null;
  }
}

/** This host's boot id, read once: it cannot change while this process runs. */
export function currentHostBootId(): string | null {
  return hostBootId ??= readHostBootId();
}

/** True only when both boots are known and differ. */
export function isFromEarlierBoot(recorded: string | null | undefined, current: string | null | undefined): boolean {
  const from = parseHostBootId(recorded);
  const here = parseHostBootId(current);
  return from !== null && here !== null && from !== here;
}

export function parsePosixPsTable(output: string): Map<number, ProcessInspection> {
  const found = new Map<number, ProcessInspection>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const match = line.trimStart().match(/^(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/);
    if (!match) continue;
    const pid = parseInt(match[1], 10);
    const ppid = parseInt(match[2], 10);
    const startTime = match[3].trim();
    const command = match[4].trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    found.set(pid, {
      pid,
      ppid: Number.isNaN(ppid) ? null : ppid,
      startTime: startTime || null,
      command: command || null
    });
  }
  return found;
}

function defaultExecFileAsync(
  file: string,
  args: readonly string[],
  options: {
    encoding: "utf8";
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    maxBuffer?: number;
    windowsHide?: boolean;
  }
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFileCallback(file, [...args], options, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout ?? ""));
    });
  });
}

/**
 * Non-blocking POSIX process table snapshot inspector for long-lived daemons.
 * Refreshes the entire process table in one asynchronous `ps` call outside SQLite locks.
 * Never falls back to synchronous `execFileSync` during `inspect()`:
 * - Dead PIDs (`kill(pid, 0)` -> ESRCH) immediately report `null` (gone).
 * - Live PIDs absent from the snapshot (newly spawned) or when `ps` failed/timed out fail closed to `undefined` (unknown).
 */
export function createAsyncProcessSnapshotInspector(
  options: AsyncProcessSnapshotOptions = {}
): AsyncProcessSnapshotInspector {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const winInspector = createWindowsProcessInspector({});
    return {
      async refresh(): Promise<boolean> {
        refreshWindowsProcessSnapshot();
        return true;
      },
      lastRefreshOk(): boolean {
        return true;
      },
      inspect(pid: number): ProcessInspection | null | undefined {
        return winInspector.inspect(pid);
      }
    };
  }

  const execAsync = options.execFileAsync ?? defaultExecFileAsync;
  const exists = options.processExists ?? processExistsViaSignal;
  const timeoutMs = options.timeoutMs ?? 5_000;
  let entries = new Map<number, ProcessInspection>();
  let lastOk = false;
  let inFlight: Promise<boolean> | null = null;

  const refresh = (): Promise<boolean> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const output = await execAsync(
          "ps",
          ["-eo", "pid=,ppid=,lstart=,command="],
          {
            encoding: "utf8",
            env: processTableEnv(),
            timeout: timeoutMs,
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true
          }
        );
        entries = parsePosixPsTable(output);
        lastOk = true;
        return true;
      } catch {
        entries = new Map();
        lastOk = false;
        return false;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  return {
    refresh,
    lastRefreshOk(): boolean {
      return lastOk;
    },
    inspect(pid: number): ProcessInspection | null | undefined {
      if (!Number.isInteger(pid) || pid <= 0) return undefined;
      if (!exists(pid)) return null;
      if (!lastOk) return undefined;
      return entries.get(pid);
    }
  };
}

/**
 * Lazily preloads liveness & start-time metadata for a batch of PIDs in one POSIX `ps`
 * call on the first `inspect()` call (zero subprocess work if never queried, and falling
 * back safely on Windows or when `ps` fails/is sandboxed).
 */
export function createBatchProcessInspector(
  pids: Iterable<number>,
  options: ProcessInspectorOptions = {}
): ProcessInspector {
  const platform = options.platform ?? process.platform;
  const fallback = createSystemProcessInspector({
    ...options,
    cacheTtlMs: options.cacheTtlMs ?? 2_000
  });
  if (platform === "win32") {
    return fallback;
  }

  const candidatePids = Array.from(pids);
  let loaded = false;
  let results: Map<number, ProcessInspection | null | undefined> | null = null;

  const ensureLoaded = (): Map<number, ProcessInspection | null | undefined> => {
    if (loaded && results) return results;
    loaded = true;
    const map = new Map<number, ProcessInspection | null | undefined>();
    const exists = options.processExists ?? processExistsViaSignal;
    const livePids: number[] = [];
    const seen = new Set<number>();

    for (const pid of candidatePids) {
      if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
      seen.add(pid);
      if (!exists(pid)) {
        map.set(pid, null);
      } else {
        livePids.push(pid);
      }
    }

    const exec = options.execFile ?? defaultExecFile;
    const chunkSize = 200;
    for (let i = 0; i < livePids.length; i += chunkSize) {
      const chunk = livePids.slice(i, i + chunkSize);
      try {
        const output = exec(
          "ps",
          ["-o", "pid=", "-o", "ppid=", "-o", "lstart=", "-o", "command=", "-p", chunk.join(",")],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            env: processTableEnv()
          }
        );
        const found = parsePosixPsTable(output);
        for (const pid of chunk) {
          const entry = found.get(pid);
          if (entry) {
            map.set(pid, entry);
          } else {
            // Process may have exited between kill(0) and ps, or ps omitted it.
            map.set(pid, exists(pid) ? undefined : null);
          }
        }
      } catch {
        // Blocked/sandboxed ps must yield `undefined` (unknown), never `null` (gone).
        for (const pid of chunk) {
          map.set(pid, undefined);
        }
      }
    }
    results = map;
    return map;
  };

  return {
    inspect(pid: number): ProcessInspection | null | undefined {
      if (!Number.isInteger(pid) || pid <= 0) return undefined;
      const map = ensureLoaded();
      if (map.has(pid)) return map.get(pid);
      return fallback.inspect(pid);
    }
  };
}

export function getCurrentProcessStartedAt(
  inspector: ProcessInspector = createSystemProcessInspector()
): string {
  return (
    inspector.inspect(process.pid)?.startTime ??
    new Date(Date.now() - process.uptime() * 1_000).toISOString()
  );
}

// Persisted ps start times use the host timezone, independent of the calling shell.
export function processTableEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  delete env.TZ;
  return env;
}

function inspectSystemProcess(
  pid: number,
  options: ProcessInspectorOptions
): ProcessInspection | null | undefined {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return undefined;
  }

  const exists = options.processExists ?? processExistsViaSignal;
  if (!exists(pid)) {
    return null;
  }

  try {
    const output = (options.execFile ?? defaultExecFile)(
      "ps",
      ["-o", "ppid=", "-o", "lstart=", "-o", "command=", "-p", String(pid)],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: processTableEnv()
      }
    ).trimEnd();

    if (!output.trim()) {
      return null;
    }

    const match = output.trimStart().match(/^(\d+)\s+(.{24})\s+(.*)$/);
    if (!match) {
      // Fallback for cases where output might differ
      return null;
    }

    const ppid = parseInt(match[1], 10);
    const startTime = match[2].trim();
    const command = match[3].trim();

    return {
      pid,
      ppid: isNaN(ppid) ? null : ppid,
      startTime: startTime || null,
      command: command || null
    };
  } catch {
    return undefined;
  }
}

// A single snapshot supplies the whole ancestry walk without one shell per PID.
type WindowsSnapshot = { processes?: Map<number, ProcessInspection>; checkedAt: number };
const windowsSnapshot: WindowsSnapshot = { checkedAt: -Infinity };

function refreshSnapshot(snapshot: WindowsSnapshot, options: ProcessInspectorOptions): void {
  if (Date.now() - snapshot.checkedAt < (options.cacheTtlMs ?? 5_000)) return;
  snapshot.processes = undefined;
  try {
    const script = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " +
      "@(Get-CimInstance Win32_Process | ForEach-Object { " +
      "@{pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; " +
      "startTime=if ($_.CreationDate) {$_.CreationDate.ToUniversalTime().ToString('o')} else {$null}; " +
      "command=$_.CommandLine} }) | ConvertTo-Json -Compress";
    const output = (options.execFile ?? defaultExecFile)("powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const rows: unknown = JSON.parse(output.replace(/^\uFEFF/, ""));
    if (!Array.isArray(rows)) throw new Error("Invalid process snapshot");
    const parsed = new Map<number, ProcessInspection>();
    for (const row of rows) {
      if (!row || typeof row !== "object" || !Number.isSafeInteger(row.pid) ||
          !Number.isSafeInteger(row.ppid) || typeof row.startTime !== "string" ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(row.startTime)) continue;
      parsed.set(row.pid, { pid: row.pid, ppid: row.ppid, startTime: row.startTime,
        command: typeof row.command === "string" ? row.command : null });
    }
    snapshot.processes = parsed;
  } catch {
    // Access denied, timeout and malformed output are unknown, not gone.
  }
  snapshot.checkedAt = Date.now();
}

/** Refresh the shared Windows snapshot outside any database transaction. */
export function refreshWindowsProcessSnapshot(options: ProcessInspectorOptions = {}): void {
  if ((options.platform ?? process.platform) === "win32") refreshSnapshot(windowsSnapshot, options);
}

function createWindowsProcessInspector(options: ProcessInspectorOptions): ProcessInspector {
  // Identity and service liveness create separate inspectors in the same CLI.
  // Share their native probe, but keep injected test probes entirely isolated.
  const snapshot: WindowsSnapshot = options.execFile || options.processExists
    ? { processes: undefined, checkedAt: -Infinity }
    : windowsSnapshot;
  return {
    inspect(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
      if (!(options.processExists ?? processExistsViaSignal)(pid)) return null;
      // Under a write lock, read the last snapshot rather than stall writers.
      if (options.canRefresh?.() ?? true) refreshSnapshot(snapshot, options);
      // A live PID absent from a cached snapshot may have just started.
      return snapshot.processes?.get(pid);
    }
  };
}

function processExistsViaSignal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    return true;
  }
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: {
    encoding: "utf8";
    stdio: ["ignore", "pipe", "ignore"];
    env?: NodeJS.ProcessEnv;
  }
): string {
  // A stalled process probe must not hold a caller (possibly a writer) forever.
  return execFileSync(file, args, { ...options, windowsHide: true,
    timeout: file === "powershell.exe" ? 5_000 : 1_000 }) as string;
}
