import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parseCommand } from "../src/cli/parser.js";
import { handleInviteCommand } from "../src/cli/room-invite.js";
import { handleRoomMove } from "../src/cli/room-move.js";
import type { Runtime } from "../src/cli/runtime.js";
import { handleUpCommand, renderPlan, renderResult } from "../src/cli/up.js";
import { TalkingStickCommands } from "../src/commands.js";
import { TalkingStickService } from "../src/service.js";
import {
  FolderTrustRegressionError,
  ensureFolderTrust,
  ensureHarnessFolderTrust,
  previewFolderTrust,
  removeFolderTrust,
  removeHarnessFolderTrust,
  renderFolderTrustPreviewLines,
  renderFolderTrustSummaryLines,
  resolveTrustConfigPath,
  validateTomlDocument
} from "../src/folder-trust.js";
import { writeLaunchRecord } from "../src/launch-record.js";
import { createSystemProcessInspector } from "../src/process-utils.js";
import { assertNotForbiddenTestHome } from "../src/test-home-guard.js";
import type { WorkspaceLaunchPlan } from "../src/workspace-launch.js";
import type { WorkspaceLaunchResult } from "../src/workspace-launch-run.js";
import { FakeHerdr } from "./fixtures/fake-herdr.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function makeRuntime(dataDir: string): Runtime {
  const service = new TalkingStickService({ dataDir });
  return {
    commands: new TalkingStickCommands(service),
    close: () => service.close()
  };
}

function createFakeLaunchFixture(prefix: string) {
  const root = makeTempDir(prefix);
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ["tt", "claude", "codex", "grok", "opencode", "agy"]) {
    fs.writeFileSync(path.join(bin, process.platform === "win32" ? `${name}.cmd` : name), "#!/bin/sh\n", { mode: 0o755 });
  }
  for (const dir of [[".claude", "skills"], [".agents", "skills"], [".gemini", "config", "skills"]]) {
    const skill = path.join(home, ...dir, "rooms");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
  }
  const herdr = new FakeHerdr();
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin,
    TALKING_STICK_DATA_DIR: dataDir,
    HERDR_ENV: "1",
    HERDR_PANE_ID: "w1:p1",
    HERDR_WORKSPACE_ID: "w1"
  };
  return { root, home, repo, bin, dataDir, herdr, env };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("folder trust configs", () => {
  test("Claude Code: marks project trust, preserves keys, respects CLAUDE_CONFIG_DIR, no-op when trusted, preserves distrust, removes cleanly", () => {
    const root = makeTempDir("tt-trust-claude-");
    const home = path.join(root, "home");
    const folder = path.join(root, "repo-a");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });
    const claudeJson = path.join(home, ".claude.json");
    fs.writeFileSync(
      claudeJson,
      JSON.stringify(
        {
          numStartups: 42,
          oauthAccount: { emailAddress: "user@example.test" },
          projects: {
            "/other/project": { hasTrustDialogAccepted: true, allowedTools: ["Read"] },
            [folder]: { allowedTools: ["Bash"] }
          }
        },
        null,
        2
      ) + "\n",
      "utf8"
    );

    const marked = ensureHarnessFolderTrust("claude", folder, { homeDir: home, env: { HOME: home } });
    expect(marked.status).toBe("marked");
    expect(marked.config_path).toBe(claudeJson);
    expect(marked.undo).toContain(".claude.json");

    const parsed = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    expect(parsed.numStartups).toBe(42);
    expect(parsed.oauthAccount).toEqual({ emailAddress: "user@example.test" });
    expect(parsed.projects["/other/project"]).toEqual({ hasTrustDialogAccepted: true, allowedTools: ["Read"] });
    expect(parsed.projects[folder]).toEqual({ allowedTools: ["Bash"], hasTrustDialogAccepted: true });
    // No lingering backup or temp files.
    expect(fs.readdirSync(home)).toEqual([".claude.json"]);

    // Second call is a zero-write no-op.
    const statBefore = fs.statSync(claudeJson);
    const repeat = ensureHarnessFolderTrust("claude", folder, { homeDir: home, env: { HOME: home } });
    expect(repeat.status).toBe("already_trusted");
    expect(fs.statSync(claudeJson).mtimeMs).toBe(statBefore.mtimeMs);
    expect(fs.statSync(claudeJson).ino).toBe(statBefore.ino);

    // Exact single-key undo keeps allowedTools on the same folder and all other projects.
    const removed = removeHarnessFolderTrust("claude", folder, { homeDir: home, env: { HOME: home } });
    expect(removed.status).toBe("removed");
    const afterRemove = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    expect(afterRemove.projects[folder]).toEqual({ allowedTools: ["Bash"] });
    expect(afterRemove.projects["/other/project"]).toEqual({ hasTrustDialogAccepted: true, allowedTools: ["Read"] });

    // Explicit distrust is preserved with zero writes.
    const declinedFolder = path.join(root, "repo-declined");
    fs.mkdirSync(declinedFolder, { recursive: true });
    afterRemove.projects[declinedFolder] = { hasTrustDialogAccepted: false };
    fs.writeFileSync(claudeJson, JSON.stringify(afterRemove, null, 2) + "\n", "utf8");
    const declinedStat = fs.statSync(claudeJson);
    const declined = ensureHarnessFolderTrust("claude", declinedFolder, { homeDir: home, env: { HOME: home } });
    expect(declined.status).toBe("explicitly_untrusted");
    expect(fs.statSync(claudeJson).mtimeMs).toBe(declinedStat.mtimeMs);
    expect(JSON.parse(fs.readFileSync(claudeJson, "utf8")).projects[declinedFolder].hasTrustDialogAccepted).toBe(false);

    // CLAUDE_CONFIG_DIR overrides ~/.claude.json location and removes empty entry cleanly.
    const customDir = path.join(root, "claude-custom");
    fs.mkdirSync(customDir, { recursive: true });
    const customEnv = { HOME: home, CLAUDE_CONFIG_DIR: customDir };
    const customMarked = ensureHarnessFolderTrust("claude", folder, { homeDir: home, env: customEnv });
    expect(customMarked.status).toBe("marked");
    expect(customMarked.config_path).toBe(path.join(customDir, ".claude.json"));
    expect(JSON.parse(fs.readFileSync(path.join(customDir, ".claude.json"), "utf8"))).toEqual({
      projects: { [folder]: { hasTrustDialogAccepted: true } }
    });
    const customRemoved = removeHarnessFolderTrust("claude", folder, { homeDir: home, env: customEnv });
    expect(customRemoved.status).toBe("removed");
    expect(JSON.parse(fs.readFileSync(path.join(customDir, ".claude.json"), "utf8"))).toEqual({ projects: {} });
  });

  test("Codex: comment- and format-preserving TOML edits, special path chars, explicit distrust preservation, and single-key removal", () => {
    const root = makeTempDir("tt-trust-codex-");
    const home = path.join(root, "home");
    const codexHome = path.join(root, "codex-home");
    const folder = path.join(root, 'work "quoted" #1');
    const existingSectionFolder = path.join(root, "existing-section");
    const untrustedFolder = path.join(root, "untrusted-folder");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(existingSectionFolder, { recursive: true });
    fs.mkdirSync(untrustedFolder, { recursive: true });

    const configToml = path.join(codexHome, "config.toml");
    const initial = [
      "# Top comment stays byte-for-byte intact",
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      "",
      "[notes]",
      'banner = """',
      `[projects."${folder.replace(/"/g, '\\"')}"]`,
      'trust_level = "untrusted"',
      '"""',
      "",
      `[projects."${existingSectionFolder}"]`,
      "# Keep this section comment",
      'sandbox_mode = "workspace-write"',
      "",
      `[projects."${untrustedFolder}"]`,
      'trust_level = "untrusted" # explicit user choice',
      ""
    ].join("\n");
    fs.writeFileSync(configToml, initial, "utf8");

    const env = { HOME: home, CODEX_HOME: codexHome };

    // 1. Appends new section even when a multiline string contains a lookalike header.
    const added = ensureHarnessFolderTrust("codex", folder, { homeDir: home, env });
    expect(added.status).toBe("marked");
    const afterAdd = fs.readFileSync(configToml, "utf8");
    expect(afterAdd).toContain("# Top comment stays byte-for-byte intact");
    expect(afterAdd).toContain("# Keep this section comment");
    expect(afterAdd).toContain(`[projects."${folder.replace(/"/g, '\\"')}"]\ntrust_level = "trusted"`);
    expect(fs.readdirSync(codexHome)).toEqual(["config.toml"]);

    // 2. Updates an existing section that has other keys without duplicating the header.
    const updated = ensureHarnessFolderTrust("codex", existingSectionFolder, { homeDir: home, env });
    expect(updated.status).toBe("marked");
    const afterUpdate = fs.readFileSync(configToml, "utf8");
    expect(afterUpdate.split(`[projects."${existingSectionFolder}"]`).length - 1).toBe(1);
    expect(afterUpdate).toContain('sandbox_mode = "workspace-write"\ntrust_level = "trusted"');

    // 3. Explicit distrust is preserved with zero writes.
    const beforeUntrusted = fs.statSync(configToml);
    const untrusted = ensureHarnessFolderTrust("codex", untrustedFolder, { homeDir: home, env });
    expect(untrusted.status).toBe("explicitly_untrusted");
    expect(fs.statSync(configToml).mtimeMs).toBe(beforeUntrusted.mtimeMs);

    // 4. Repeat is zero-write no-op.
    const beforeRepeat = fs.statSync(configToml);
    expect(ensureHarnessFolderTrust("codex", folder, { homeDir: home, env }).status).toBe("already_trusted");
    expect(fs.statSync(configToml).mtimeMs).toBe(beforeRepeat.mtimeMs);

    // 5. Removing single entry from appended section deletes the empty section cleanly,
    //    while removing from existingSectionFolder keeps its other keys & comments.
    expect(removeHarnessFolderTrust("codex", folder, { homeDir: home, env }).status).toBe("removed");
    expect(removeHarnessFolderTrust("codex", existingSectionFolder, { homeDir: home, env }).status).toBe("removed");
    const finalToml = fs.readFileSync(configToml, "utf8");
    expect(finalToml).toBe(initial);
  });

  test("Grok: comment-preserving trusted_folders.toml edit with decided_at, distrust preservation, and single-key removal", () => {
    const root = makeTempDir("tt-trust-grok-");
    const home = path.join(root, "home");
    const grokHome = path.join(root, "grok-home");
    const folder = path.join(root, "proj");
    const untrustedFolder = path.join(root, "declined");
    fs.mkdirSync(grokHome, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(untrustedFolder, { recursive: true });

    const trustedToml = path.join(grokHome, "trusted_folders.toml");
    const initial = [
      "# Grok folder trust decisions",
      `[folders."${untrustedFolder}"]`,
      "trusted = false",
      "decided_at = 1700000000",
      ""
    ].join("\n");
    fs.writeFileSync(trustedToml, initial, "utf8");

    const env = { HOME: home, GROK_HOME: grokHome };
    const fixedNow = () => 1795890761_999;

    const added = ensureHarnessFolderTrust("grok", folder, { homeDir: home, env, now: fixedNow });
    expect(added.status).toBe("marked");
    const afterAdd = fs.readFileSync(trustedToml, "utf8");
    expect(afterAdd).toContain("# Grok folder trust decisions");
    expect(afterAdd).toContain(`[folders."${folder}"]\ntrusted = true\ndecided_at = 1795890761\n`);

    expect(ensureHarnessFolderTrust("grok", folder, { homeDir: home, env, now: fixedNow }).status).toBe("already_trusted");
    expect(ensureHarnessFolderTrust("grok", untrustedFolder, { homeDir: home, env, now: fixedNow }).status).toBe("explicitly_untrusted");

    expect(removeHarnessFolderTrust("grok", folder, { homeDir: home, env }).status).toBe("removed");
    expect(fs.readFileSync(trustedToml, "utf8")).toBe(initial);
  });

  test("Antigravity and OpenCode: appends trustedWorkspaces preserving keys, removes cleanly, OpenCode is not_needed", () => {
    const root = makeTempDir("tt-trust-agy-");
    const home = path.join(root, "home");
    const folder = path.join(root, "ws");
    const agyDir = path.join(home, ".gemini", "antigravity-cli");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });

    const settingsPath = path.join(agyDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ toolPermission: "always-proceed", trustedWorkspaces: ["/already/here"] }, null, 2) + "\n",
      "utf8"
    );

    const added = ensureHarnessFolderTrust("antigravity", folder, { homeDir: home, env: { HOME: home } });
    expect(added.status).toBe("marked");
    const after = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    expect(after).toEqual({
      toolPermission: "always-proceed",
      trustedWorkspaces: ["/already/here", folder]
    });

    expect(ensureHarnessFolderTrust("antigravity", folder, { homeDir: home, env: { HOME: home } }).status).toBe("already_trusted");
    expect(removeHarnessFolderTrust("antigravity", folder, { homeDir: home, env: { HOME: home } }).status).toBe("removed");
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toEqual({
      toolPermission: "always-proceed",
      trustedWorkspaces: ["/already/here"]
    });

    const opencode = ensureHarnessFolderTrust("opencode", folder, { homeDir: home, env: { HOME: home } });
    expect(opencode.status).toBe("not_needed");
    expect(opencode.config_path).toBeNull();
  });

  test("canonicalizes symlinks, refuses home directory and root, and test-home guard blocks real ~/.claude.json", () => {
    const root = makeTempDir("tt-trust-scope-");
    const home = path.join(root, "home");
    const realFolder = path.join(root, "real-folder");
    const symlinkFolder = path.join(root, "link-folder");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(realFolder, { recursive: true });
    fs.symlinkSync(realFolder, symlinkFolder);

    const marked = ensureHarnessFolderTrust("claude", symlinkFolder, { homeDir: home, env: { HOME: home } });
    expect(marked.status).toBe("marked");
    expect(marked.folder).toBe(realFolder);
    const parsed = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    expect(Object.keys(parsed.projects)).toEqual([realFolder]);

    expect(ensureHarnessFolderTrust("claude", home, { homeDir: home, env: { HOME: home } }).status).toBe("skipped");
    expect(ensureHarnessFolderTrust("claude", "/", { homeDir: home, env: { HOME: home } }).status).toBe("skipped");

    const forbiddenHome = process.env.TT_TEST_FORBID_HOME!;
    expect(() => assertNotForbiddenTestHome(path.join(forbiddenHome, ".claude.json"), "folder trust")).toThrow(
      /Refusing to resolve real home/
    );
  });

  test("concurrent modification: retries up to 3 times and preserves external writer edits, or fails safely after 3 conflicts", () => {
    const root = makeTempDir("tt-trust-race-");
    const home = path.join(root, "home");
    const folder = path.join(root, "repo");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });
    const claudeJson = path.join(home, ".claude.json");
    fs.writeFileSync(claudeJson, JSON.stringify({ existingKey: 1 }, null, 2) + "\n", "utf8");

    // External writer modifies file once right before rename -> retry merges both keys.
    let attempts = 0;
    const retried = ensureHarnessFolderTrust("claude", folder, {
      homeDir: home,
      env: { HOME: home },
      onBeforeRename(attempt, filePath) {
        attempts++;
        if (attempt === 0) {
          fs.writeFileSync(filePath, JSON.stringify({ existingKey: 1, externalSession: "live-1" }, null, 2) + "\n", "utf8");
        }
      }
    });
    expect(retried.status).toBe("marked");
    expect(attempts).toBe(2);
    const merged = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    expect(merged.existingKey).toBe(1);
    expect(merged.externalSession).toBe("live-1");
    expect(merged.projects[folder].hasTrustDialogAccepted).toBe(true);
    expect(fs.readdirSync(home)).toEqual([".claude.json"]);

    // External writer modifies file on every attempt -> fails safely after 3 attempts, leaving external state intact.
    const folder2 = path.join(root, "repo-2");
    fs.mkdirSync(folder2, { recursive: true });
    let conflictAttempts = 0;
    const conflicted = ensureHarnessFolderTrust("claude", folder2, {
      homeDir: home,
      env: { HOME: home },
      onBeforeRename(attempt, filePath) {
        conflictAttempts++;
        fs.writeFileSync(
          filePath,
          JSON.stringify({ existingKey: 1, externalSeq: attempt + 10 }, null, 2) + "\n",
          "utf8"
        );
      }
    });
    expect(conflicted.status).toBe("failed");
    expect(conflictAttempts).toBe(3);
    expect(conflicted.detail).toMatch(/changed concurrently.*3 attempts/i);
    const afterConflict = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    expect(afterConflict.externalSeq).toBe(12);
    expect(afterConflict.projects).toBeUndefined();
    // No lingering temp files, lock dirs, or backup copies.
    expect(fs.readdirSync(home)).toEqual([".claude.json"]);
  });

  test("previewFolderTrust writes zero files, creates zero directories, and formats clear preview & summary lines", () => {
    const root = makeTempDir("tt-trust-preview-");
    const home = path.join(root, "nonexistent-home");
    const folder = path.join(root, "repo");
    fs.mkdirSync(folder, { recursive: true });

    const entries = previewFolderTrust(["claude", "codex", "grok", "antigravity", "opencode"], folder, {
      homeDir: home,
      env: { HOME: home }
    });
    expect(fs.existsSync(home)).toBe(false);
    expect(entries.map((e) => [e.agent, e.status])).toEqual([
      ["claude", "would_mark"],
      ["codex", "would_mark"],
      ["grok", "would_mark"],
      ["antigravity", "would_mark"],
      ["opencode", "not_needed"]
    ]);

    const previewLines = renderFolderTrustPreviewLines(entries, { homeDir: home, env: { HOME: home } });
    expect(previewLines.join("\n")).toContain("~/.claude.json");
    expect(previewLines.join("\n")).toContain("~/.codex/config.toml");
    expect(previewLines.join("\n")).toContain("~/.grok/trusted_folders.toml");
    expect(previewLines.join("\n")).toContain("~/.gemini/antigravity-cli/settings.json");
    expect(previewLines.join("\n")).toContain("none needed");

    const applied = ensureFolderTrust(["claude", "codex"], folder, { homeDir: home, env: { HOME: home } });
    const summary = renderFolderTrustSummaryLines(applied, { homeDir: home, env: { HOME: home } });
    expect(summary).toHaveLength(1);
    expect(summary[0]).toContain(`Marked ${folder} trusted for claude, codex.`);
    expect(summary[0]).toContain("Undo:");

    const removed = removeFolderTrust(["claude", "codex"], folder, { homeDir: home, env: { HOME: home } });
    expect(removed.map((r) => r.status)).toEqual(["removed", "removed"]);
  });

  test("reaps stale sibling lock owned by a dead process", () => {
    const root = makeTempDir("tt-trust-lock-");
    const home = path.join(root, "home");
    const folder = path.join(root, "repo");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });
    const configPath = resolveTrustConfigPath("claude", { homeDir: home, env: { HOME: home } })!;
    const lockPath = `${configPath}.shrooms.lock`;
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid: 999999, started_at: "old", token: "dead" }));

    const result = ensureHarnessFolderTrust("claude", folder, {
      homeDir: home,
      env: { HOME: home },
      inspector: { inspect: () => null }
    });
    expect(result.status).toBe("marked");
    expect(fs.existsSync(lockPath)).toBe(false);
  });
  test("post-rename verification throws FolderTrustRegressionError if pre-existing top-level keys regress", () => {
    const root = makeTempDir("tt-trust-regress-");
    const home = path.join(root, "home");
    const folder = path.join(root, "repo");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });

    const claudeJson = path.join(home, ".claude.json");
    fs.writeFileSync(claudeJson, JSON.stringify({ oauthAccount: { email: "a@b.test" }, numStartups: 5 }) + "\n", "utf8");
    expect(() =>
      ensureHarnessFolderTrust("claude", folder, {
        homeDir: home,
        env: { HOME: home },
        onAfterRename(filePath) {
          // Simulate an external writer clobbering pre-existing top-level keys right after rename.
          fs.writeFileSync(filePath, JSON.stringify({ projects: { [folder]: { hasTrustDialogAccepted: true } } }) + "\n");
        }
      })
    ).toThrow(FolderTrustRegressionError);

    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(codexToml, 'approval_policy = "never"\n\n[ui]\ntheme = "dark"\n', "utf8");
    expect(() =>
      ensureHarnessFolderTrust("codex", folder, {
        homeDir: home,
        env: { HOME: home },
        onAfterRename(filePath) {
          fs.writeFileSync(filePath, `[projects."${folder}"]\ntrust_level = "trusted"\n`, "utf8");
        }
      })
    ).toThrow(FolderTrustRegressionError);
  });

  test("TOML inline tables: preserves distrust in root inline table and refuses occupied inline tables without corrupting valid TOML", () => {
    const root = makeTempDir("tt-trust-toml-inline-");
    const home = path.join(root, "home");
    const codexHome = path.join(root, "codex");
    const grokHome = path.join(root, "grok");
    const folder = path.join(root, "room");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(grokHome, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });

    // 1. Codex: [projects] with "<folder>" = {} (occupied inline table, no trust decision yet).
    const codexToml = path.join(codexHome, "config.toml");
    const codexOccupied = `[projects]\n"${folder}" = {}\n`;
    fs.writeFileSync(codexToml, codexOccupied, "utf8");
    const codexOccupiedRes = ensureHarnessFolderTrust("codex", folder, { homeDir: home, env: { HOME: home, CODEX_HOME: codexHome } });
    expect(codexOccupiedRes.status).toBe("failed");
    expect(fs.readFileSync(codexToml, "utf8")).toBe(codexOccupied);
    expect(validateTomlDocument(fs.readFileSync(codexToml, "utf8"))).toBeNull();

    // 2. Grok: [folders] with "<folder>" = { decided_at = 100 }.
    const grokToml = path.join(grokHome, "trusted_folders.toml");
    const grokOccupied = `[folders]\n"${folder}" = { decided_at = 100 }\n`;
    fs.writeFileSync(grokToml, grokOccupied, "utf8");
    const grokOccupiedRes = ensureHarnessFolderTrust("grok", folder, { homeDir: home, env: { HOME: home, GROK_HOME: grokHome } });
    expect(grokOccupiedRes.status).toBe("failed");
    expect(fs.readFileSync(grokToml, "utf8")).toBe(grokOccupied);
    expect(validateTomlDocument(fs.readFileSync(grokToml, "utf8"))).toBeNull();

    // 3. Root inline projects table containing explicit untrusted decision.
    const rootInlineUntrusted = `projects = { "${folder}" = { trust_level = "untrusted" } }\n`;
    fs.writeFileSync(codexToml, rootInlineUntrusted, "utf8");
    const rootUntrustedRes = ensureHarnessFolderTrust("codex", folder, { homeDir: home, env: { HOME: home, CODEX_HOME: codexHome } });
    expect(rootUntrustedRes.status).toBe("explicitly_untrusted");
    expect(fs.readFileSync(codexToml, "utf8")).toBe(rootInlineUntrusted);

    // 4. Root inline projects = {} (cannot append [projects."<folder>"] under TOML 1.0).
    const rootInlineEmpty = "projects = {}\n";
    fs.writeFileSync(codexToml, rootInlineEmpty, "utf8");
    const rootEmptyRes = ensureHarnessFolderTrust("codex", folder, { homeDir: home, env: { HOME: home, CODEX_HOME: codexHome } });
    expect(rootEmptyRes.status).toBe("failed");
    expect(fs.readFileSync(codexToml, "utf8")).toBe(rootInlineEmpty);

    // 5. Independent validator (smol-toml) rejects duplicate/conflicting tables and invalid TOML 1.0 scalars,
    //    and accepts valid dotted-parent / child-header TOML without losing comments or formatting.
    expect(validateTomlDocument(`[projects]\n"${folder}" = {}\n\n[projects."${folder}"]\ntrust_level = "trusted"\n`)).not.toBeNull();
    expect(validateTomlDocument(`projects = {}\n\n[projects."${folder}"]\ntrust_level = "trusted"\n`)).not.toBeNull();
    expect(validateTomlDocument("number = 01\n")).not.toBeNull();
    expect(validateTomlDocument("number = +0x123\n")).not.toBeNull();

    const dottedParentChild = [
      "[fruit]",
      'apple.color = "red"',
      "[fruit.apple.texture]",
      "smooth = true",
      ""
    ].join("\n");
    fs.writeFileSync(codexToml, dottedParentChild, "utf8");
    const dottedChildRes = ensureHarnessFolderTrust("codex", folder, { homeDir: home, env: { HOME: home, CODEX_HOME: codexHome } });
    expect(dottedChildRes.status).toBe("marked");
    const afterDottedChild = fs.readFileSync(codexToml, "utf8");
    expect(afterDottedChild.startsWith(dottedParentChild)).toBe(true);
    expect(afterDottedChild).toContain(`[projects."${folder}"]\ntrust_level = "trusted"\n`);
    expect(validateTomlDocument(afterDottedChild)).toBeNull();

    const invalidScalar = "number = 01\n";
    fs.writeFileSync(codexToml, invalidScalar, "utf8");
    const invalidScalarRes = ensureHarnessFolderTrust("codex", folder, { homeDir: home, env: { HOME: home, CODEX_HOME: codexHome } });
    expect(invalidScalarRes.status).toBe("failed");
    expect(fs.readFileSync(codexToml, "utf8")).toBe(invalidScalar);
  });

  test("refuses symlinked config files on preview, add, and remove while leaving symlink and target intact", () => {
    const root = makeTempDir("tt-trust-symlink-");
    const home = path.join(root, "home");
    const codexDir = path.join(home, ".codex");
    const targetDir = path.join(root, "dotfiles");
    const folder = path.join(root, "room");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });

    const realClaude = path.join(targetDir, "claude.json");
    const initialClaude = JSON.stringify({ projects: { [folder]: { hasTrustDialogAccepted: true } } }, null, 2) + "\n";
    fs.writeFileSync(realClaude, initialClaude, "utf8");
    const linkClaude = path.join(home, ".claude.json");
    fs.symlinkSync(realClaude, linkClaude);

    const realCodex = path.join(targetDir, "codex.toml");
    const initialCodex = 'approval_policy = "never"\n';
    fs.writeFileSync(realCodex, initialCodex, "utf8");
    const linkCodex = path.join(codexDir, "config.toml");
    fs.symlinkSync(realCodex, linkCodex);

    const preview = previewFolderTrust(["claude", "codex"], folder, { homeDir: home, env: { HOME: home } });
    expect(preview.map((e) => e.status)).toEqual(["failed", "failed"]);
    expect(preview[0].detail).toMatch(/symlink/i);

    const addCodex = ensureHarnessFolderTrust("codex", folder, { homeDir: home, env: { HOME: home } });
    expect(addCodex.status).toBe("failed");
    expect(addCodex.detail).toMatch(/symlink/i);
    expect(fs.lstatSync(linkCodex).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realCodex, "utf8")).toBe(initialCodex);

    const removeClaude = removeHarnessFolderTrust("claude", folder, { homeDir: home, env: { HOME: home } });
    expect(removeClaude.status).toBe("failed");
    expect(removeClaude.detail).toMatch(/symlink/i);
    expect(fs.lstatSync(linkClaude).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realClaude, "utf8")).toBe(initialClaude);
  });
});

describe("pre-trust integration with rooms up, rooms invite --pane, and rooms move", () => {
  test("rooms up --print previews folder trust without writing; rooms up marks only launched harnesses", async () => {
    const { home, env, repo, dataDir, herdr } = createFakeLaunchFixture("tt-trust-up-");
    const runtime = makeRuntime(dataDir);
    try {
      // 1. Preview writes nothing.
      let previewed: WorkspaceLaunchPlan | undefined;
      await handleUpCommand(runtime, parseCommand(["up", "--agents", "claude,codex", "--print"]), {
        cwd: repo,
        env,
        homeDir: home,
        runner: herdr.runner,
        readStartTime: (pid) => herdr.startTimes.get(pid) ?? null,
        onPreview: (plan) => { previewed = plan; }
      });
      expect(previewed?.status).toBe("ready");
      expect(previewed?.folder_trust?.map((e) => [e.agent, e.status])).toEqual([
        ["claude", "would_mark"],
        ["codex", "would_mark"]
      ]);
      expect(renderPlan(previewed!, { homeDir: home, env })).toContain("Folder trust:");
      expect(fs.existsSync(path.join(home, ".claude.json"))).toBe(false);
      expect(fs.existsSync(path.join(home, ".codex", "config.toml"))).toBe(false);

      // 2. Actual launch marks claude & codex (and NOT grok, which was not launched).
      let launchResult: WorkspaceLaunchResult | undefined;
      await handleUpCommand(runtime, parseCommand(["up", "--agents", "claude,codex", "--timeout", "10ms"]), {
        cwd: repo,
        env,
        homeDir: home,
        runner: herdr.runner,
        readStartTime: (pid) => herdr.startTimes.get(pid) ?? null,
        sleep: async () => {},
        onResult: (result) => { launchResult = result; }
      });
      expect(fs.existsSync(path.join(home, ".claude.json"))).toBe(true);
      expect(fs.existsSync(path.join(home, ".codex", "config.toml"))).toBe(true);
      expect(fs.existsSync(path.join(home, ".grok", "trusted_folders.toml"))).toBe(false);

      const claudeCfg = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
      expect(claudeCfg.projects[repo]?.hasTrustDialogAccepted).toBe(true);
      const codexCfg = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      expect(codexCfg).toContain(`[projects."${repo}"]\ntrust_level = "trusted"`);

      const rendered = renderResult(previewed!, launchResult!, { homeDir: home, env });
      expect(rendered).toContain(`Marked ${repo} trusted for claude, codex.`);
      expect(rendered).toContain("Undo:");
    } finally {
      runtime.close();
    }
  });

  test("rooms invite --pane previews without writing and marks folder on actual pane invite", async () => {
    const { home, env, repo, dataDir, herdr } = createFakeLaunchFixture("tt-trust-invite-");
    const runtime = makeRuntime(dataDir);
    const stdout: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      const room = runtime.commands.openRoom({ context_path: repo });

      // Preview: zero writes.
      await handleInviteCommand(runtime, parseCommand(["invite", "codex", "--pane", "--print", "--text"]), () => room, {
        cwd: repo,
        env,
        homeDir: home,
        runner: herdr.runner,
        readStartTime: (pid) => herdr.startTimes.get(pid) ?? null
      });
      expect(fs.existsSync(path.join(home, ".codex", "config.toml"))).toBe(false);
      expect(stdout.join("")).toContain("Folder trust:");
      expect(stdout.join("")).toContain("would mark");

      stdout.length = 0;
      await handleInviteCommand(runtime, parseCommand(["invite", "codex", "--pane", "--text"]), () => room, {
        cwd: repo,
        env,
        homeDir: home,
        runner: herdr.runner,
        readStartTime: (pid) => herdr.startTimes.get(pid) ?? null,
        joinTimeoutMs: 10,
        sleep: async () => {}
      });
      const codexCfg = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      expect(codexCfg).toContain(`[projects."${repo}"]\ntrust_level = "trusted"`);
      expect(stdout.join("")).toContain(`Marked ${repo} trusted for codex.`);
      expect(stdout.join("")).toContain("Undo:");
    } finally {
      process.stdout.write = origWrite;
      runtime.close();
    }
  });

  test("rooms move --print previews destination trust without writing; pane relaunch marks destination folder", async () => {
    const { root, home, bin, dataDir } = createFakeLaunchFixture("tt-trust-move-");
    const source = path.join(root, "src-repo");
    const dest = path.join(root, "dst-repo");
    fs.mkdirSync(source, { recursive: true });
    execFileSync("git", ["-C", source, "init", "--quiet"]);
    execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "init"]);
    execFileSync("git", ["clone", "--quiet", source, dest]);

    // Minimal fake herdr executable on PATH so openPaneSession inside handleRoomMove runs isolated.
    const fakeHerdrBin = path.join(bin, "herdr");
    fs.writeFileSync(
      fakeHerdrBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "pane" && args[1] === "layout") {
  console.log(JSON.stringify({ result: { layout: { panes: [{ pane_id: "w1:p1", rect: { width: 200, height: 50 } }] } } }));
} else if (args[0] === "agent" && args[1] === "list") {
  console.log(JSON.stringify({ result: { agents: [] } }));
} else if (args[0] === "integration" && args[1] === "status") {
  console.log("claude: current (v1) (test-hook)\\ncodex: current (v1) (test-hook)");
} else if (args[0] === "tab" && args[1] === "create") {
  console.log(JSON.stringify({ result: { root_pane: { pane_id: "w1:p2" }, tab: { tab_id: "w1:t2", workspace_id: "w1", number: 2, label: "dst-repo" } } }));
} else if (args[0] === "pane" && args[1] === "split") {
  console.log(JSON.stringify({ result: { pane: { pane_id: "w1:p3" } } }));
} else if (args[0] === "pane" && args[1] === "run") {
  console.log(JSON.stringify({ result: { ran: true } }));
} else if (args[0] === "agent" && args[1] === "start") {
  console.log(JSON.stringify({ result: { agent: { name: "claude", kind: "claude", pane_id: "w1:p3", pid: 99999, session_id: "s1", status: "idle" } } }));
} else {
  console.log(JSON.stringify({ result: {} }));
}
`,
      { mode: 0o755 }
    );

    const savedEnv = {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      TALKING_STICK_DATA_DIR: process.env.TALKING_STICK_DATA_DIR,
      HERDR_ENV: process.env.HERDR_ENV,
      HERDR_PANE_ID: process.env.HERDR_PANE_ID,
      HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID
    };
    const stdout: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    process.env.HOME = home;
    process.env.PATH = `${bin}:${savedEnv.PATH ?? ""}`;
    process.env.TALKING_STICK_DATA_DIR = dataDir;
    process.env.HERDR_ENV = "1";
    process.env.HERDR_PANE_ID = "w1:p1";
    process.env.HERDR_WORKSPACE_ID = "w1";

    const runtime = makeRuntime(dataDir);
    try {
      const room = runtime.commands.openRoom({ context_path: source });
      // Seed a confirmed pane launch record + active member so makePlan plans a claude pane relaunch.
      writeLaunchRecord(dataDir, {
        canonical_path: source,
        chat_pane_id: "w1:p1",
        agents: {
          claude: {
            herdr_name: "claude-src",
            pane_id: "w1:p2",
            state: "confirmed",
            member_id: "claude:prev-1",
            updated_at: new Date().toISOString()
          }
        },
        updated_at: new Date().toISOString()
      });
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      try {
        const startedAt = createSystemProcessInspector().inspect(child.pid!)?.startTime ?? null;
        const claudeIdentity = {
          agent_id: "claude:prev-1",
          harness_name: "claude",
          process_metadata: {
            harness_name: "claude",
            host_id: os.hostname(),
            pid: child.pid!,
            process_started_at: startedAt,
            harness_host_id: os.hostname(),
            harness_pid: child.pid!,
            harness_process_started_at: startedAt,
            harness_session_id: "claude:prev-1"
          }
        };
        runtime.commands.joinPath(claudeIdentity, { context_path: source, room_id: room.room_id });

        // 1. Move preview: shows Folder trust for destination without writing ~/.claude.json.
        await handleRoomMove(runtime, parseCommand(["move", dest, "--print", "--text", "--agent", "human:op"]), dest, () => room);
        expect(fs.existsSync(path.join(home, ".claude.json"))).toBe(false);
        expect(stdout.join("")).toContain("Folder trust:");
        expect(stdout.join("")).toContain(`would mark ${dest}`);

        // Keep the simulated pane process alive through move planning (avoiding
        // dependence on the 1s process-liveness cache) and terminate it once
        // shutdown begins so verifySourceStopped observes it exit.
        const origStartRoomDown = runtime.commands.startRoomDown.bind(runtime.commands);
        runtime.commands.startRoomDown = (input) => {
          const result = origStartRoomDown(input);
          child.kill("SIGKILL");
          return result;
        };

        // 2. Real move marks destination folder trusted in ~/.claude.json before opening panes.
        //    (The fake pane never joins, so openPanes throws after marking trust and omits the stale trust-prompt blame.)
        let moveError: Error | undefined;
        try {
          await handleRoomMove(runtime, parseCommand(["move", dest, "--timeout", "10ms", "--agent", "human:op"]), dest, () => room);
        } catch (error) {
          moveError = error as Error;
        }
        expect(moveError?.message).toContain(`Marked ${dest} trusted for claude.`);
        expect(moveError?.message).not.toContain("A first-time folder trust prompt is a likely cause.");

        const claudeCfg = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
        expect(claudeCfg.projects[dest]?.hasTrustDialogAccepted).toBe(true);
        expect(claudeCfg.projects[source]).toBeUndefined();
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
          await exited;
        }
      }
    } finally {
      process.stdout.write = origWrite;
      runtime.close();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
