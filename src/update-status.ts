import fs from "node:fs";
import path from "node:path";
import { readBuildInfo, type BuildInfo } from "./build-info.js";
import { candidateCommit, isPlainCheckout } from "./checkout-update.js";
import { resolvePackageRoot } from "./portal/theme.js";
import type { ProcessLivenessReader } from "./server/daemon.js";
import { inspectServerState } from "./server/root.js";
import { readServerBuild, readServerDaemonStatus, type ServerBuild } from "./server/snapshot.js";

/** One update the portal carried out or gave up on, kept for whoever looks afterwards. */
export interface UpdateResult {
  at: string;
  ok: boolean;
  from: string;
  to: string;
  message: string;
}

export function updateResultPath(dataDir: string): string {
  return path.join(dataDir, "portal-update.json");
}

export function readUpdateResult(dataDir: string): UpdateResult | null {
  try {
    const value = JSON.parse(fs.readFileSync(updateResultPath(dataDir), "utf8")) as Partial<UpdateResult> | null;
    return value && typeof value.at === "string" && typeof value.ok === "boolean" && typeof value.from === "string" &&
      typeof value.to === "string" && typeof value.message === "string"
      ? { at: value.at, ok: value.ok, from: value.from, to: value.to, message: value.message } : null;
  } catch {
    return null;
  }
}

/**
 * The build the rooms server is running, with its process. Null unless that process is alive now:
 * a record left by a server that started and died says nothing about what runs.
 */
export function readRunningServerBuild(dataDir: string, liveness?: ProcessLivenessReader): { pid: number; build: ServerBuild } | null {
  try {
    const state = inspectServerState(dataDir);
    if (state.kind !== "ready" || readServerDaemonStatus(path.join(state.root.dir, "owner.lock"), liveness) !== "running") return null;
    return readServerBuild(state.root.dir);
  } catch {
    return null;
  }
}

/** Which build runs, which is installed, and how the last update from the portal went. Read only. */
export interface UpdateStatus {
  /** The build the running server loaded; null when it is not running or does not say. */
  server_build: ServerBuild | null;
  /** The build on disk that a restart would load. */
  installed_build: Pick<BuildInfo, "id" | "label" | "version" | "commit">;
  /** A commit built by the portal and waiting to be installed there. */
  prepared: string | null;
  last: UpdateResult | null;
}

export function readUpdateStatus(dataDir: string, options: { packageRoot?: string; liveness?: ProcessLivenessReader } = {}): UpdateStatus {
  const packageRoot = options.packageRoot ?? resolvePackageRoot();
  const installed = readBuildInfo(packageRoot);
  const server = readRunningServerBuild(dataDir, options.liveness)?.build ?? null;
  let prepared: string | null = null;
  try {
    prepared = isPlainCheckout(packageRoot) ? candidateCommit(packageRoot) : null;
  } catch { /* not a checkout */ }
  return {
    server_build: server,
    installed_build: { id: installed.id, label: installed.label, version: installed.version, commit: installed.commit },
    prepared,
    last: readUpdateResult(dataDir)
  };
}

/** The same facts as plain lines, for `tt server status` and chat. Empty when there is nothing to say. */
export function updateStatusLines(status: UpdateStatus): string[] {
  const lines: string[] = [];
  if (status.server_build) {
    const behind = status.server_build.id !== status.installed_build.id;
    lines.push(`Server build: ${status.server_build.label}` +
      (behind ? ` · installed: ${status.installed_build.label} (runs after the server restarts)` : ""));
  }
  if (status.prepared) lines.push(`Update built and waiting: ${status.prepared.slice(0, 7)}. Install it from the portal.`);
  if (status.last) {
    lines.push(`Last update from the portal: ${status.last.message} (${status.last.at.slice(0, 16).replace("T", " ")} UTC)`);
  }
  return lines;
}
