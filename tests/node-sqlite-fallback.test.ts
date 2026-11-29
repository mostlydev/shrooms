import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const hasCompatibleBuiltin = spawnSync(process.execPath, ["-e", `
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:", { open: false });
  process.exitCode = "isTransaction" in db ? 0 : 1;
`]).status === 0;

function runWithAddonLoadFailure(script: string, mode = "abi") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-sqlite-abi-"));
  scratchDirs.push(dir);
  const preload = path.join(dir, "preload.cjs");
  fs.writeFileSync(preload, `
    const path = require("node:path");
    const Module = require("node:module");
    const mode = process.env.TT_SQLITE_TEST_FAILURE;
    const dlopen = process.dlopen;
    process.dlopen = function(module, filename, ...flags) {
      if (path.basename(filename) === "better_sqlite3.node") {
        throw Object.assign(new Error(mode === "unrelated" ? "invalid binary" : "NODE_MODULE_VERSION mismatch"), {
          code: "ERR_DLOPEN_FAILED"
        });
      }
      return dlopen.call(this, module, filename, ...flags);
    };
    if (mode === "no-builtin" || mode === "old-builtin") {
      const load = Module._load;
      Module._load = function(id, ...args) {
        if (id === "node:sqlite") {
          if (mode === "old-builtin") return { DatabaseSync: class DatabaseSync {} };
          throw Object.assign(new Error("Unknown builtin"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
        }
        return load.call(this, id, ...args);
      };
    }
  `);
  return spawnSync(process.execPath, ["--require", preload, "--input-type=module", "-e", script, dir], {
    encoding: "utf8",
    env: { ...process.env, TT_SQLITE_TEST_FAILURE: mode },
    timeout: 10000
  });
}

test.skipIf(!hasCompatibleBuiltin)("uses built-in SQLite after an ABI mismatch with existing-file and busy-lock semantics", () => {
  const result = runWithAddonLoadFailure(`
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { openSqlite } from "./dist/sqlite.js";
    import { isSqliteBusy } from "./dist/errors.js";

    const missing = path.join(process.argv[1], "missing ? #.sqlite");
    assert.throws(() => openSqlite(missing, { readonly: true }), /unable to open/);
    assert.throws(() => openSqlite(missing, { fileMustExist: true }), /unable to open/);
    assert.equal(fs.existsSync(missing), false);

    const file = path.join(process.argv[1], "existing #.sqlite");
    const writer = openSqlite(file);
    assert.equal(writer.open, true);
    assert.deepEqual(writer.pragma("busy_timeout"), [{ timeout: 5000 }]);
    writer.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, body TEXT)");
    writer.prepare("BEGIN IMMEDIATE").run();
    assert.equal(writer.inTransaction, true);
    writer.prepare("INSERT INTO entries (body) VALUES (?)").run("scratch");
    const contender = openSqlite(file, { fileMustExist: true, timeout: 5 });
    assert.throws(() => contender.prepare("BEGIN IMMEDIATE").run(), isSqliteBusy);
    assert.equal(contender.inTransaction, false);
    contender.close();
    writer.prepare("COMMIT").run();
    assert.equal(writer.inTransaction, false);
    writer.close();
    assert.equal(writer.open, false);

    const reader = openSqlite(file, { readonly: true, timeout: 25 });
    assert.deepEqual(reader.pragma("busy_timeout"), [{ timeout: 25 }]);
    assert.deepEqual(reader.prepare("SELECT body FROM entries").all(), [{ body: "scratch" }]);
    assert.equal(reader.prepare("SELECT body FROM entries WHERE id = 0").get(), undefined);
    assert.throws(() => reader.exec("DELETE FROM entries"), /readonly/);
    reader.close();
  `);
  expect(result.status, result.stderr).toBe(0);
});

test.each([
  ["no-builtin", /npm rebuild better-sqlite3.*standalone rooms binary/],
  ["old-builtin", /npm rebuild better-sqlite3.*standalone rooms binary/],
  ["unrelated", /Error: invalid binary/]
])("reports the expected error for %s", (mode, expected) => {
  const result = runWithAddonLoadFailure(`
    import { openSqlite } from "./dist/sqlite.js";
    openSqlite(":memory:");
  `, mode);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(expected);
});
