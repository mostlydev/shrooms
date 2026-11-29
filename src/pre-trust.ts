import { ensureFolderTrust, previewFolderTrust, type FolderTrustOptions, type FolderTrustStatus } from "./folder-trust.js";
import type { LaunchAgent } from "./workspace-launch.js";

export interface PreTrustResult {
  status: FolderTrustStatus;
  detail: string;
  /** How to remove the trust mark again, when one was written. */
  undo?: string;
}

/**
 * Marks a folder as trusted for a harness before a pane starts it there, so
 * the agent does not stop at a first-run trust prompt. A preview reads the
 * harness config and writes nothing.
 */
export function preTrustFolder(harness: LaunchAgent, cwd: string,
  options: FolderTrustOptions & { preview: boolean }): PreTrustResult {
  const { preview, ...trust } = options;
  const [entry] = preview ? previewFolderTrust([harness], cwd, trust) : ensureFolderTrust([harness], cwd, trust);
  return { status: entry.status, detail: entry.detail, ...(entry.undo ? { undo: entry.undo } : {}) };
}
