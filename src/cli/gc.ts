import { formatBytes } from "../attachments.js";
import { collectProfileGarbage, type ProfileGcReport } from "../profile-gc.js";
import { sanitizeChatText } from "./chat-format.js";
import { deriveCliIdentity } from "./identity.js";
import { printResult } from "./output.js";
import { hasOption, type ParsedCommand } from "./parser.js";

export const GC_USAGE = "rooms gc [--dry-run] [--vacuum]";

export function formatProfileGc(result: ProfileGcReport, chat = false): string {
  const lines = [result.dry_run ? "Profile GC preview" : "Profile GC complete"];
  const verb = result.dry_run ? "reclaimable" : "removed";
  for (const [owner, tables] of Object.entries(result.owners)) {
    const total = Object.values(tables).reduce((sum, count) => sum + count, 0);
    lines.push(`${owner[0]!.toUpperCase()}${owner.slice(1)}: ${total} ${verb}`);
  }
  lines.push(`Attachments: ${result.attachments} ${verb}`);
  lines.push(`Sessions: ${result.grok_session_records} Grok records · ${result.cli_sessions} CLI entries ${verb}`);
  const backupBytes = result.backups.reduce((sum, backup) => sum + backup.bytes, 0);
  lines.push(`Legacy backups: ${result.backups.length} ${verb} · ${formatBytes(backupBytes)}`);
  for (const backup of result.backups) {
    lines.push(`  ${chat ? sanitizeChatText(backup.path) : JSON.stringify(backup.path)}`);
  }
  for (const [name, db] of Object.entries(result.databases)) {
    const size = result.vacuumed
      ? `${formatBytes(db.before_bytes)} → ${formatBytes(db.after_bytes)}`
      : `${formatBytes(db.before_bytes)} · ${formatBytes(db.reusable_bytes)} reusable after cleanup`;
    lines.push(`${name}.sqlite: ${size}`);
  }
  if (chat) lines.push("/gc preview · /gc apply clean · /gc vacuum clean and compact");
  return lines.join("\n");
}

export function handleGcCommand(parsed: ParsedCommand): void {
  if (parsed.positionals.length || [...parsed.options].some(([flag, value]) =>
    !["dry-run", "vacuum", "json", "text", "agent"].includes(flag) ||
    (flag === "agent" ? typeof value !== "string" : value !== true))) {
    throw new Error(`Usage: ${GC_USAGE}`);
  }
  const dryRun = hasOption(parsed, "dry-run");
  if (!dryRun && !deriveCliIdentity(parsed).agent_id.startsWith("human:")) {
    throw new Error("Run rooms gc from an operator shell. Use rooms gc --dry-run to preview.");
  }
  const report = collectProfileGarbage({ dryRun, vacuum: hasOption(parsed, "vacuum") });
  printResult(parsed, report, () => formatProfileGc(report));
}
