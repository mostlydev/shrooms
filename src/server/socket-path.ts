import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertNotForbiddenTestHome } from "../test-home-guard.js";
import { canonicalPath, ServerPathTooLongError, ServerStateError } from "./root.js";

// Server UNIX sockets live outside HOME so long user home directories never
// hit the OS sun_path cap (104 bytes on macOS, 108 on Linux). Durable state
// (server.sqlite, owner.lock, root.json, logs) remains in the state root, and
// owner.lock records the live socket path for every reader.

export function socketPathMax(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? 103 : 107;
}

export function socketIdFor(stateDir: string): string {
  return createHash("sha256").update(canonicalPath(stateDir)).digest("hex").slice(0, 16);
}

/**
 * Private bind name used before chmod 0600 and atomic rename onto publicName.
 * The default "ffff" suffix is a 4-hex placeholder used only for length-budget checks.
 */
export function privateSocketName(publicName: string, suffix = "ffff"): string {
  const stem = publicName.endsWith(".sock") ? publicName.slice(0, -5) : publicName;
  return `.${stem}-${suffix}.sock`;
}

export function socketFitsPathLimit(
  dir: string,
  publicName: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === "win32") return true;
  const maxBytes = socketPathMax(platform);
  const privatePath = path.join(dir, privateSocketName(publicName));
  const publicPath = path.join(dir, publicName);
  return Buffer.byteLength(privatePath) <= maxBytes && Buffer.byteLength(publicPath) <= maxBytes;
}

/**
 * Verifies that dir is a real, non-symlink directory owned by this user and
 * inaccessible to group/other. Refuses anything another local user could
 * have pre-created or symlinked.
 */
export function ensurePrivateSocketDir(
  rawDir: string,
  options: { recursive?: boolean; uid?: number; platform?: NodeJS.Platform } = {}
): string {
  const platform = options.platform ?? process.platform;
  const uid = options.uid ?? process.getuid?.();
  try {
    fs.mkdirSync(rawDir, { recursive: Boolean(options.recursive), mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(rawDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new ServerStateError(`${rawDir} is not a private directory.`);
  }
  if (platform !== "win32") {
    if (uid !== undefined && stat.uid !== uid) {
      throw new ServerStateError(`${rawDir} is owned by another user.`);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new ServerStateError(`${rawDir} is accessible to other users.`);
    }
  }
  return canonicalPath(rawDir);
}

/** Validates an explicit TT_SERVER_SOCKET_DIR before writing it into launchd or binding. */
export function validateExplicitSocketDir(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform; uid?: number; create?: boolean } = {}
): string | null {
  const explicit = env.TT_SERVER_SOCKET_DIR;
  if (explicit === undefined) return null;
  if (!path.isAbsolute(explicit)) {
    throw new ServerStateError("TT_SERVER_SOCKET_DIR must be an absolute directory.");
  }
  const platform = options.platform ?? process.platform;
  const guarded = assertNotForbiddenTestHome(path.resolve(explicit), "server socket");
  if (platform === "win32") return guarded;
  const dir = options.create
    ? ensurePrivateSocketDir(guarded, { recursive: true, uid: options.uid, platform })
    : canonicalPath(guarded);
  const publicName = `${socketIdFor(stateDir)}.sock`;
  if (!socketFitsPathLimit(dir, publicName, platform)) {
    throw new ServerPathTooLongError(
      `The server socket path ${path.join(dir, publicName)} is too long. ` +
      "Set TT_SERVER_SOCKET_DIR to a shorter absolute directory."
    );
  }
  return dir;
}

export type SocketPlacement = "explicit" | "xdg_runtime" | "tmp" | "tmp_mkdtemp" | "state_dir" | "win32_pipe";

export interface ResolvedBindSocket {
  dir: string;
  socketPath: string;
  placement: SocketPlacement;
}

export interface ResolveBindSocketOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  uid?: number;
  tmpRoot?: string;
}

/**
 * Chooses and verifies the socket directory for runServer to bind.
 * - Explicit TT_SERVER_SOCKET_DIR: validated strictly, no silent fallback.
 * - Default on Linux: $XDG_RUNTIME_DIR/tt-srv -> /tmp/tt-srv-<uid> -> mkdtemp -> stateDir.
 * - Default on macOS: /private/tmp/tt-srv-<uid> -> mkdtemp -> stateDir.
 */
export function resolveBindSocketPath(
  stateDir: string,
  options: ResolveBindSocketOptions = {}
): ResolvedBindSocket {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const id = socketIdFor(stateDir);
  const publicName = `${id}.sock`;

  const explicit = validateExplicitSocketDir(stateDir, env, { platform, uid, create: true });
  if (platform === "win32") {
    return { dir: explicit ?? "", socketPath: `\\\\.\\pipe\\tt-srv-${id}`, placement: "win32_pipe" };
  }
  if (explicit) {
    return { dir: explicit, socketPath: path.join(explicit, publicName), placement: "explicit" };
  }

  const failures: string[] = [];
  const tryDirectory = (rawDir: string, name: string, recursive = false): { dir: string; socketPath: string } | null => {
    try {
      const dir = ensurePrivateSocketDir(rawDir, { recursive, uid, platform });
      if (!socketFitsPathLimit(dir, name, platform)) {
        failures.push(`${dir} is too long`);
        return null;
      }
      return { dir, socketPath: path.join(dir, name) };
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      return null;
    }
  };

  if (platform !== "darwin" && env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)) {
    try {
      const runtimeStat = fs.lstatSync(env.XDG_RUNTIME_DIR);
      const trustedRuntime = runtimeStat.isDirectory() && !runtimeStat.isSymbolicLink() &&
        runtimeStat.uid === uid && (runtimeStat.mode & 0o077) === 0;
      if (trustedRuntime) {
        const chosen = tryDirectory(path.join(canonicalPath(env.XDG_RUNTIME_DIR), "tt-srv"), publicName);
        if (chosen) return { ...chosen, placement: "xdg_runtime" };
      }
    } catch { /* fall through to /tmp */ }
  }

  const tmpBase = canonicalPath(options.tmpRoot ?? "/tmp");
  const primaryTmp = tryDirectory(path.join(tmpBase, `tt-srv-${uid}`), publicName);
  if (primaryTmp) return { ...primaryTmp, placement: "tmp" };

  try {
    const made = fs.mkdtempSync(path.join(tmpBase, `tt-srv-${uid}-`));
    fs.chmodSync(made, 0o700);
    const dir = ensurePrivateSocketDir(made, { uid, platform });
    if (socketFitsPathLimit(dir, publicName, platform)) {
      return { dir, socketPath: path.join(dir, publicName), placement: "tmp_mkdtemp" };
    }
    fs.rmSync(made, { recursive: true, force: true });
    failures.push(`${dir} is too long`);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  const stateFallback = tryDirectory(canonicalPath(stateDir), "intake.sock");
  if (stateFallback) return { ...stateFallback, placement: "state_dir" };

  throw new ServerPathTooLongError(
    `Could not prepare a private server socket directory (${failures.join("; ")}). ` +
    "Set TT_SERVER_SOCKET_DIR to a short, private absolute directory."
  );
}
