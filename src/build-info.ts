import fs from "node:fs";
import path from "node:path";
import { resolvePackageRoot } from "./portal/theme.js";

/** Which build a process is running, or which one is on disk now. */
export interface BuildInfo {
  /** Differs whenever the build on disk was replaced, even by one of the same commit. */
  id: string;
  version: string;
  commit: string | null;
  built_at: string | null;
  /** What an operator reads: the version, and the short commit for a build made from a checkout. */
  label: string;
}

function packageVersion(root: string): string {
  try {
    const version = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Reads the stamp the build wrote beside its output. A build without one
 * (an older build, or a package that ships no stamp) is known by its version
 * alone, so two such builds of one version cannot be told apart.
 */
export function readBuildInfo(packageRoot = resolvePackageRoot()): BuildInfo {
  let stamp: { version?: unknown; commit?: unknown; modified?: unknown; built_at?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(packageRoot, "dist", "build.json"), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stamp = parsed;
  } catch { /* no stamp */ }
  const version = typeof stamp.version === "string" && stamp.version ? stamp.version : packageVersion(packageRoot);
  const commit = typeof stamp.commit === "string" && /^[0-9a-f]{7,64}$/.test(stamp.commit) ? stamp.commit : null;
  const builtAt = typeof stamp.built_at === "string" && stamp.built_at ? stamp.built_at : null;
  const label = commit ? `${version} · ${commit.slice(0, 7)}${stamp.modified === true ? " (modified)" : ""}` : version;
  return { id: [version, commit ?? "", builtAt ?? ""].join("+"), version, commit, built_at: builtAt, label };
}
