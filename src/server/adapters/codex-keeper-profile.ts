import fs from "node:fs";
import path from "node:path";
import { StartProtocolError } from "../adapter.js";
import { keeperCodexFlags } from "./codex-keeper-policy.js";

const launcher = "/usr/bin/sandbox-exec";
function refuse(): never {
  throw new StartProtocolError("Codex keeper isolation requires macOS confinement and an intact private profile.", {});
}

export function requireKeeperConfinement(): void {
  if (process.platform !== "darwin") refuse();
  try { fs.accessSync(launcher, fs.constants.X_OK); } catch { refuse(); }
}

function privateDirectory(dir: string): void {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || fs.realpathSync(dir) !== dir) refuse();
}

function profilePaths(state: string, id: string) {
  if (!/^[a-f0-9]{32}$/.test(id) || !path.isAbsolute(state)) refuse();
  const root = path.join(state, "codex-keeper-" + id);
  return { root, cwd: path.join(root, "cwd"), home: path.join(root, "home"),
    profile: path.join(root, "profile"), tmp: path.join(root, "tmp") };
}

// The ID lives in the worker record and is never derived from the mutable
// alias. A missing profile on restart must never create a replacement.
export function createKeeperProfile(state: string, id: string): string {
  requireKeeperConfinement();
  const dirs = profilePaths(state, id);
  try {
    privateDirectory(state);
    for (const dir of [dirs.root, dirs.cwd, dirs.home, dirs.profile, dirs.tmp]) fs.mkdirSync(dir, { mode: 0o700 });
    return dirs.cwd;
  } catch { refuse(); }
}

export function inspectKeeperProfile(state: string, id: string) {
  const dirs = profilePaths(state, id);
  try {
    privateDirectory(state);
    for (const dir of Object.values(dirs)) privateDirectory(dir);
    if (fs.readdirSync(dirs.cwd).length || fs.lstatSync(path.join(dirs.root, "sign-in"), { throwIfNoEntry: false })) refuse();
    for (const name of ["config.toml", "AGENTS.md", "AGENTS.override.md", "hooks.json", "rules", "plugins"]) {
      if (fs.lstatSync(path.join(dirs.profile, name), { throwIfNoEntry: false })) refuse();
    }
    const auth = fs.lstatSync(path.join(dirs.profile, "auth.json"), { throwIfNoEntry: false });
    if (auth && (!auth.isFile() || auth.nlink !== 1 || auth.uid !== process.getuid?.() || (auth.mode & 0o077))) refuse();
    return { ...dirs, signInNeeded: !auth };
  } catch { refuse(); }
}

// Paths are SBPL parameters, never interpolated policy source. The provider
// transport needs DNS and TLS. No children, listeners, local sockets or other
// executables. Thread permissions independently disallow all tool networking.
const policy = `(version 1)
(deny default)
(import "system.sb")
(deny network*)
(allow mach-lookup (global-name "com.apple.dnssd.service"))
(allow network-outbound (remote tcp "*:443"))
(allow sysctl-read)
(allow file-read-metadata file-test-existence (path-ancestors (param "ROOT")))
(allow file-read* (literal "/" "/dev/null" "/dev/urandom" "/dev/random")
  (literal (param "BIN")) (literal (param "ROOT")) (subpath (param "CWD")))
(allow file-write* (literal "/dev/null"))
(allow file-read* file-write* (subpath (param "HOME")) (subpath (param "PROFILE")) (subpath (param "TMP")))
(deny process-fork process-exec)
(allow process-exec (literal (param "BIN")))`;

export function confinedKeeperCommand(state: string, id: string, native: string) {
  requireKeeperConfinement();
  const { root, cwd, home, profile, tmp, signInNeeded } = inspectKeeperProfile(state, id);
  if (!path.isAbsolute(native) || fs.realpathSync(native) !== native || native.startsWith(root + path.sep)) refuse();
  const params = { ROOT: root, CWD: cwd, HOME: home, PROFILE: profile, TMP: tmp, BIN: native };
  const prefix = Object.entries(params).flatMap(([key, value]) => ["-D", key + "=" + value]);
  return { command: launcher, cwd, signInNeeded,
    env: { HOME: home, CODEX_HOME: profile, TMPDIR: tmp, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
    args: [...prefix, "-p", policy, native, ...keeperCodexFlags(), "app-server", "--listen", "stdio://"] };
}

// This marker sits above the child's writable directories. Reserve the first
// launch before thread/start. An interrupted first launch is never permission
// to create another chat. Both process generations must name the same thread.
export function reserveKeeperThread(root: string, resume?: string): void {
  const file = path.join(root, "thread");
  try {
    if (resume === undefined) {
      fs.writeFileSync(file, "", { mode: 0o600, flag: "wx", flush: true });
      return;
    }
    const stat = fs.lstatSync(file);
    if (!resume.trim() || !stat.isFile() || stat.nlink !== 1 || stat.size > 512 ||
        fs.readFileSync(file, "utf8") !== resume) refuse();
  } catch { refuse(); }
}

export function rememberKeeperThread(root: string, id: string): void {
  if (!id.trim() || Buffer.byteLength(id) > 512) refuse();
  const fd = fs.openSync(path.join(root, "thread"), fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size || stat.nlink !== 1) refuse();
    fs.writeFileSync(fd, id);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
