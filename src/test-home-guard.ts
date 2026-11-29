import os from "node:os";
import path from "node:path";

function isWithin(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Fail loudly during tests if code resolves a path inside the real user's home
 * directory for skills, LaunchAgents, data, or server state. No-op outside tests.
 */
export function assertNotForbiddenTestHome(targetPath: string, kind: string): string {
  const forbidden = process.env.TT_TEST_FORBID_HOME?.trim();
  if (!forbidden) return targetPath;
  const resolvedTarget = path.resolve(targetPath);
  const resolvedForbidden = path.resolve(forbidden);
  const resolvedTmp = path.resolve(os.tmpdir());
  if (isWithin(resolvedTarget, resolvedTmp)) return targetPath;
  if (isWithin(resolvedTarget, resolvedForbidden)) {
    throw new Error(`Refusing to resolve real home for ${kind} during tests: ${targetPath}`);
  }
  return targetPath;
}
