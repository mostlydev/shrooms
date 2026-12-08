import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { ProtocolError } from "./errors.js";

export const HEADLESS_ACCESS_NOTICE =
  "Headless members run with full access and can use tools without asking you. " +
  "Choose restricted mode to keep the harness's permission rules.";

function acknowledgmentPath(dataDir: string): string {
  return path.join(dataDir, "headless-full-access-ack-v1");
}

export function hasHeadlessAccessAcknowledgment(dataDir: string): boolean {
  try {
    return fs.readFileSync(acknowledgmentPath(dataDir), "utf8") === "acknowledged\n";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function acknowledgeHeadlessAccess(dataDir: string): void {
  writeFileAtomic(acknowledgmentPath(dataDir), "acknowledged\n", 0o600);
}

export function confirmPortalHeadlessAccess(dataDir: string, confirmed: boolean): void {
  if (hasHeadlessAccessAcknowledgment(dataDir)) return;
  if (!confirmed) throw new ProtocolError("headless_access_confirmation_required", HEADLESS_ACCESS_NOTICE);
  acknowledgeHeadlessAccess(dataDir);
}
