import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROTECTED_HOME_SUBDIRS: readonly string[] = [
  ".claude",
  ".claude.json",
  ".agents",
  ".gemini",
  ".codex",
  ".grok",
  ".opencode",
  ".config",
  ".local",
  "Library",
  "AppData"
];

function isWithin(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isForeignWindowsPath(targetPath: string): boolean {
  return process.platform !== "win32" && /^[A-Za-z]:[\\/]/.test(targetPath);
}

function isScratchTmpPath(resolvedTarget: string): boolean {
  const roots = [path.resolve(os.tmpdir()), "/tmp", "/private/tmp"];
  try {
    roots.push(fs.realpathSync(os.tmpdir()));
  } catch {
    // Ignore if tmpdir cannot be resolved.
  }
  return roots.some((root) => isWithin(resolvedTarget, root));
}

/**
 * Fail loudly during tests if code resolves a state/config/skill/LaunchAgent path
 * inside the real user's home directory or real XDG state roots. No-op outside tests.
 */
export function assertNotForbiddenTestHome(targetPath: string, kind: string): string {
  const forbidden = process.env.TT_TEST_FORBID_HOME?.trim();
  const forbiddenXdgRaw = process.env.TT_TEST_FORBID_XDG?.trim();
  if (!forbidden && !forbiddenXdgRaw) return targetPath;
  if (isForeignWindowsPath(targetPath)) return targetPath;

  const resolvedTarget = path.resolve(targetPath);
  if (isScratchTmpPath(resolvedTarget)) return targetPath;

  if (forbidden) {
    const resolvedForbidden = path.resolve(forbidden);
    if (
      resolvedTarget === resolvedForbidden ||
      PROTECTED_HOME_SUBDIRS.some((sub) => isWithin(resolvedTarget, path.join(resolvedForbidden, sub)))
    ) {
      throw new Error(`Refusing to resolve real home for ${kind} during tests: ${targetPath}`);
    }
  }

  if (forbiddenXdgRaw) {
    for (const entry of forbiddenXdgRaw.split(path.delimiter).map((v) => v.trim()).filter(Boolean)) {
      const resolvedEntry = path.resolve(entry);
      if (!isScratchTmpPath(resolvedEntry) && isWithin(resolvedTarget, resolvedEntry)) {
        throw new Error(`Refusing to resolve real home for ${kind} during tests: ${targetPath}`);
      }
    }
  }

  return targetPath;
}
