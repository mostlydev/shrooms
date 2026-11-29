import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function buildArchive(options: {
  assetsDir: string;
  version: string;
  postInstallOutput?: string[];
  postInstallError?: string;
  legacyNoPostInstall?: boolean;
}) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "tt-install-stage-"));
  roots.push(stage);
  const skillDir = options.legacyNoPostInstall ? "skills/talking-stick" : "skills/rooms";
  fs.mkdirSync(path.join(stage, skillDir), { recursive: true });
  const script = options.legacyNoPostInstall
    ? '#!/bin/sh\n[ "$1" = post-install ] && { echo "Unknown command: post-install" >&2; exit 1; }\necho standalone-fixture\n'
    : options.postInstallError
      ? `#!/bin/sh
if [ "$1" = post-install ]; then
  printf '%s\\n' '${options.postInstallError.replace(/'/g, "'\\''")}' >&2
  exit 1
fi
echo standalone-fixture-${options.version}
`
      : `#!/bin/sh
if [ "$1" = post-install ]; then
  shift
  bin_dir=
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --bin-dir) bin_dir=$2; shift 2 ;;
      *) shift ;;
    esac
  done
  install_dir=$(cd "$(dirname "$0")/../.." && pwd -P)
  release_name=$(basename "$(cd "$(dirname "$0")" && pwd -P)")
  ln -sfn "releases/$release_name" "$install_dir/current"
${(options.postInstallOutput ?? ["rooms_ready"]).includes("rooms_ready") ? '  [ -n "$bin_dir" ] && ln -sfn "$bin_dir/tt" "$bin_dir/rooms"' : ""}
${(options.postInstallOutput ?? ["rooms_ready"]).map((line) => `  printf '%s\\n' '${line.replace(/'/g, "'\\''")}'`).join("\n")}
  exit 0
fi
if [ "$1" = install ]; then
  echo "SHOULD_NOT_AUTO_RUN_INSTALL" >&2
  exit 99
fi
echo standalone-fixture-${options.version}
`;
  fs.writeFileSync(path.join(stage, "tt"), script, { mode: 0o755 });
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ version: options.version }));
  fs.writeFileSync(path.join(stage, skillDir, "SKILL.md"), "fixture");
  const name = `talking-stick_${options.version}_${process.platform}_${process.arch}.tar.gz`;
  const archive = path.join(options.assetsDir, name);
  execFileSync("tar", ["-czf", archive, "-C", stage, "."]);
  const digest = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  fs.writeFileSync(path.join(options.assetsDir, "checksums.txt"), `${digest}  ${name}\n`);
  return { archive, name, digest };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-install-test-"));
  roots.push(root);
  const assets = path.join(root, "assets");
  fs.mkdirSync(assets);
  const { archive } = buildArchive({ assetsDir: assets, version: "0.23.0", legacyNoPostInstall: true });
  const bin = path.join(root, "bin with spaces");
  const install = path.join(root, "data with spaces");
  const run = () => spawnSync("sh", ["scripts/install.sh", "--base-url", assets, "--bin-dir", bin, "--install-dir", install], { encoding: "utf8" });
  return { root, assets, archive, bin, install, run };
}

function throwawayHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-install-home-"));
  roots.push(root);
  const home = path.join(root, "home");
  const assets = path.join(root, "assets");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(assets, { recursive: true });
  return { root, home, assets, defaultBin: path.join(home, ".local", "bin") };
}

describe.skipIf(process.platform === "win32")("standalone installer", () => {
  it("installs a verified archive with adjacent skills and can be rerun", () => {
    const f = fixture();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    const binary = fs.realpathSync(path.join(f.bin, "tt"));
    expect(binary.startsWith(fs.realpathSync(f.install))).toBe(true);
    expect(fs.readFileSync(path.join(path.dirname(binary), "skills/talking-stick/SKILL.md"), "utf8")).toBe("fixture");
    expect(execFileSync(binary, ["--help"], { encoding: "utf8" }).trim()).toBe("standalone-fixture");
    expect(fs.realpathSync(path.join(f.install, "current", "tt"))).toBe(binary);
    // rooms update reruns the installer with this bin directory.
    expect(fs.readFileSync(path.join(f.install, "install-receipt"), "utf8"))
      .toBe(`bin_dir=${fs.realpathSync(f.bin)}\n`);
    expect(f.run().status).toBe(0);
    expect(fs.realpathSync(path.join(f.bin, "tt"))).toBe(binary);
  });

  it("rejects a changed archive without replacing an existing installation", () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const before = fs.readlinkSync(path.join(f.bin, "tt"));
    fs.appendFileSync(f.archive, "corruption");
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("checksum mismatch");
    expect(fs.readlinkSync(path.join(f.bin, "tt"))).toBe(before);
  });

  it("prompts fresh installs on PATH with rooms install --all (or tt when rooms is occupied) without auto-running it", () => {
    const t = throwawayHome();
    buildArchive({ assetsDir: t.assets, version: "0.44.2", postInstallOutput: ["rooms_ready"] });
    const onPath = spawnSync("sh", ["scripts/install.sh", "--base-url", t.assets], {
      encoding: "utf8",
      env: { HOME: t.home, PATH: `${t.defaultBin}:/usr/bin:/bin`, SHELL: "/bin/zsh" }
    });
    expect(onPath.status, onPath.stderr).toBe(0);
    expect(onPath.stderr).not.toContain("SHOULD_NOT_AUTO_RUN_INSTALL");
    expect(onPath.stdout).toContain("Next step: install skills and hooks for your coding agents:\n  rooms install --all\n");
    expect(onPath.stdout).not.toContain("~/.zshrc");

    const t2 = throwawayHome();
    buildArchive({ assetsDir: t2.assets, version: "0.44.2", postInstallOutput: ["rooms_occupied"] });
    const occupied = spawnSync("sh", ["scripts/install.sh", "--base-url", t2.assets], {
      encoding: "utf8",
      env: { HOME: t2.home, PATH: `${t2.defaultBin}:/usr/bin:/bin`, SHELL: "/bin/zsh" }
    });
    expect(occupied.status, occupied.stderr).toBe(0);
    expect(occupied.stdout).toContain("Next step: install skills and hooks for your coding agents:\n  tt install --all\n");
  });

  it("prints shell-specific copyable PATH setup on fresh installs not on PATH", () => {
    const bashRc = process.platform === "darwin" ? "~/.bash_profile" : "~/.bashrc";
    const cases: Array<{ shell: string; expectedPathCmd: string }> = [
      { shell: "/bin/zsh", expectedPathCmd: `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc` },
      { shell: "/bin/bash", expectedPathCmd: `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ${bashRc} && source ${bashRc}` },
      { shell: "/opt/homebrew/bin/fish", expectedPathCmd: `fish_add_path --move "$HOME/.local/bin"` },
      { shell: "/bin/sh", expectedPathCmd: `export PATH="$HOME/.local/bin:$PATH"` }
    ];
    for (const entry of cases) {
      const t = throwawayHome();
      buildArchive({ assetsDir: t.assets, version: "0.44.2", postInstallOutput: ["rooms_ready"] });
      const env: NodeJS.ProcessEnv = { HOME: t.home, PATH: "/usr/bin:/bin", SHELL: entry.shell };
      const result = spawnSync("sh", ["scripts/install.sh", "--base-url", t.assets], { encoding: "utf8", env });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Next steps: add ~/.local/bin to PATH, then install skills and hooks:\n");
      expect(result.stdout).toContain(`  ${entry.expectedPathCmd}\n  rooms install --all\n`);
    }

    // Verify the printed zsh command actually executes cleanly and puts tt on PATH.
    const verify = throwawayHome();
    buildArchive({ assetsDir: verify.assets, version: "0.44.2", postInstallOutput: ["rooms_ready"] });
    const install = spawnSync("sh", ["scripts/install.sh", "--base-url", verify.assets], {
      encoding: "utf8",
      env: { HOME: verify.home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" }
    });
    expect(install.status, install.stderr).toBe(0);
    const pathLine = install.stdout.split("\n").find((line) => line.includes(">> ~/.zshrc"));
    expect(pathLine).toBeTruthy();
    const check = spawnSync("sh", ["-c", `${pathLine!.trim().replace("source ~/.zshrc", ". ~/.zshrc")} && command -v tt`], {
      encoding: "utf8",
      env: { HOME: verify.home, PATH: "/usr/bin:/bin" }
    });
    expect(check.status, check.stderr).toBe(0);
    expect(fs.realpathSync(check.stdout.trim())).toBe(fs.realpathSync(path.join(verify.defaultBin, "tt")));
  });

  it("summarizes upgrades and reinstalls without prompting to re-run rooms install --all", () => {
    const t = throwawayHome();
    const assetsOld = path.join(t.root, "assets-old");
    const assetsNew = path.join(t.root, "assets-new");
    fs.mkdirSync(assetsOld);
    fs.mkdirSync(assetsNew);
    buildArchive({ assetsDir: assetsOld, version: "0.44.1", postInstallOutput: ["rooms_ready"] });
    buildArchive({ assetsDir: assetsNew, version: "0.44.2", postInstallOutput: ["repointed ~/.claude/skills/rooms", "rooms_ready"] });

    const onPathEnv = { HOME: t.home, PATH: `${t.defaultBin}:/usr/bin:/bin`, SHELL: "/bin/zsh" };
    const first = spawnSync("sh", ["scripts/install.sh", "--base-url", assetsOld], { encoding: "utf8", env: onPathEnv });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("rooms install --all");

    const upgrade = spawnSync("sh", ["scripts/install.sh", "--base-url", assetsNew], { encoding: "utf8", env: onPathEnv });
    expect(upgrade.status, upgrade.stderr).toBe(0);
    expect(upgrade.stdout).toContain("Upgraded from 0.44.1 to 0.44.2 (skills updated); no extra setup needed.\n");
    expect(upgrade.stdout).toContain("Restart any open agent sessions or `rooms chat` to use the new version.\n");
    expect(upgrade.stdout).not.toContain("rooms install --all");

    // Reinstalling the same version with no skill changes reports reinstall concisely.
    buildArchive({ assetsDir: assetsNew, version: "0.44.2", postInstallOutput: ["rooms_ready"] });
    const reinstall = spawnSync("sh", ["scripts/install.sh", "--base-url", assetsNew], { encoding: "utf8", env: onPathEnv });
    expect(reinstall.status, reinstall.stderr).toBe(0);
    expect(reinstall.stdout).toContain("Reinstalled 0.44.2; no extra setup needed.\n");
    expect(reinstall.stdout).not.toContain("rooms install --all");

    // Upgrade when bin_dir is NOT on PATH still prints the shell PATH command.
    const upgradeNoPath = spawnSync("sh", ["scripts/install.sh", "--base-url", assetsNew], {
      encoding: "utf8",
      env: { HOME: t.home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" }
    });
    expect(upgradeNoPath.status, upgradeNoPath.stderr).toBe(0);
    expect(upgradeNoPath.stdout).toContain("Add ~/.local/bin to PATH, then restart open agent sessions or `rooms chat`:\n");
    expect(upgradeNoPath.stdout).toContain(`echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`);
  });

  it("includes the PATH prepend command when another tt shadows the installed bin dir", () => {
    const t = throwawayHome();
    const otherBin = path.join(t.root, "other-bin");
    fs.mkdirSync(otherBin);
    fs.writeFileSync(path.join(otherBin, "tt"), "#!/bin/sh\necho old\n", { mode: 0o755 });
    buildArchive({ assetsDir: t.assets, version: "0.44.2", postInstallOutput: ["rooms_ready"] });

    const result = spawnSync("sh", ["scripts/install.sh", "--base-url", t.assets], {
      encoding: "utf8",
      env: { HOME: t.home, PATH: `${otherBin}:${t.defaultBin}:/usr/bin:/bin`, SHELL: "/bin/zsh" }
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Your PATH currently selects");
    expect(result.stdout).toContain("Next steps: add ~/.local/bin to PATH, then install skills and hooks:\n");
    expect(result.stdout).toContain("rooms install --all");
  });

  it("falls back to tt install --all when an unrelated rooms binary sits earlier on PATH", () => {
    const t = throwawayHome();
    const otherBin = path.join(t.root, "other-bin");
    fs.mkdirSync(otherBin);
    fs.writeFileSync(path.join(otherBin, "rooms"), "#!/bin/sh\necho unrelated-rooms\n", { mode: 0o755 });
    buildArchive({ assetsDir: t.assets, version: "0.44.2", postInstallOutput: ["rooms_ready"] });

    // tt resolves from defaultBin (on PATH), while rooms resolves from otherBin first.
    const result = spawnSync("sh", ["scripts/install.sh", "--base-url", t.assets], {
      encoding: "utf8",
      env: { HOME: t.home, PATH: `${otherBin}:${t.defaultBin}:/usr/bin:/bin`, SHELL: "/bin/zsh" }
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Your PATH currently selects ${path.join(otherBin, "rooms")} for rooms.`);
    expect(result.stdout).toContain("Next step: install skills and hooks for your coding agents:\n  tt install --all\n");
    expect(result.stdout).not.toContain("  rooms install --all");
  });

  it("does not claim no extra setup needed when post-install reports a real migration failure", () => {
    const t = throwawayHome();
    const assetsOld = path.join(t.root, "assets-old");
    const assetsBroken = path.join(t.root, "assets-broken");
    fs.mkdirSync(assetsOld);
    fs.mkdirSync(assetsBroken);
    buildArchive({ assetsDir: assetsOld, version: "0.44.1", postInstallOutput: ["rooms_ready"] });
    buildArchive({ assetsDir: assetsBroken, version: "0.44.2", postInstallError: "server state locked by another process" });

    const env = { HOME: t.home, PATH: `${t.defaultBin}:/usr/bin:/bin`, SHELL: "/bin/zsh" };
    expect(spawnSync("sh", ["scripts/install.sh", "--base-url", assetsOld], { encoding: "utf8", env }).status).toBe(0);

    const upgrade = spawnSync("sh", ["scripts/install.sh", "--base-url", assetsBroken], { encoding: "utf8", env });
    expect(upgrade.status).toBe(0);
    expect(upgrade.stderr).toContain("Skipped skill-link migration: server state locked by another process");
    expect(upgrade.stdout).toContain("Upgraded from 0.44.1 to 0.44.2, but post-install migration did not complete.\n");
    expect(upgrade.stdout).not.toContain("no extra setup needed");
    expect(upgrade.stdout).toContain("  tt install --all\n");
  });
});
