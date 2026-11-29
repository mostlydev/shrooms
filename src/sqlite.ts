import { createRequire } from "node:module";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type BetterSqlite3 from "better-sqlite3";

// The store speaks better-sqlite3's API. Node normally uses that driver, with
// node:sqlite as a fallback when the installed addon targets another Node ABI.
// The standalone Bun binary uses bun:sqlite.
export type SqliteDatabase = BetterSqlite3.Database;

export interface OpenSqliteOptions {
  /** Open an existing database without write access. */
  readonly?: boolean;
  /** Bun only: read a stable database without locking or looking for a WAL. */
  immutable?: boolean;
  /** Fail instead of creating the file when it does not exist. */
  fileMustExist?: boolean;
  /** Busy timeout in milliseconds applied when the database opens. */
  timeout?: number;
}

const requireModule = createRequire(import.meta.url);
const SQLITE_OPEN_READONLY = 0x01;
const SQLITE_OPEN_URI = 0x40;

export function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

export function openSqlite(file: string, options: OpenSqliteOptions = {}): SqliteDatabase {
  if (!isBunRuntime()) {
    if (options.immutable) throw new Error("Immutable SQLite reads require Bun");
    // better-sqlite3 rejects options that are present but undefined.
    const access = options.readonly ? { readonly: true, fileMustExist: true }
      : options.fileMustExist === undefined ? {} : { fileMustExist: options.fileMustExist };
    try {
      const Database = requireModule("better-sqlite3") as typeof BetterSqlite3;
      return new Database(file, {
        ...access,
        ...(options.timeout !== undefined ? { timeout: options.timeout } : {})
      });
    } catch (error) {
      // The addon is loaded by the constructor, after require() succeeds.
      if (!(error instanceof Error) || !("code" in error) ||
          error.code !== "ERR_DLOPEN_FAILED" || !error.message.includes("NODE_MODULE_VERSION")) throw error;
      return openNodeSqlite(file, options, error);
    }
  }
  const { Database } = requireModule("bun:sqlite") as { Database: BunDatabaseConstructor };
  // strict: a missing bind throws, as in better-sqlite3, instead of binding NULL.
  const access = options.readonly ? { readonly: true } : { readwrite: true, create: !options.fileMustExist };
  let db: BunDatabase;
  if (options.immutable) {
    const uri = pathToFileURL(file);
    uri.searchParams.set("immutable", "1");
    // The object form does not set SQLITE_OPEN_URI on Linux.
    db = new Database(uri.href, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI);
  } else {
    db = new Database(file, { strict: true, ...access });
  }
  if (options.timeout !== undefined) db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.timeout))}`);
  return wrapBunDatabase(db);
}

function openNodeSqlite(file: string, options: OpenSqliteOptions, bindingError: Error): SqliteDatabase {
  const unsupported = () => new Error(
    `The installed better-sqlite3 addon targets a different Node.js version. ` +
    `Run npm rebuild better-sqlite3 with Node ${process.version}, use the Node version that installed it, ` +
    "or install the standalone rooms binary.",
    { cause: bindingError }
  );
  let Database: typeof DatabaseSync;
  try {
    ({ DatabaseSync: Database } = requireModule("node:sqlite") as typeof import("node:sqlite"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_UNKNOWN_BUILTIN_MODULE") {
      throw unsupported();
    }
    throw error;
  }
  let filename = file;
  if (options.fileMustExist && !options.readonly && file !== ":memory:") {
    // SQLite's mode=rw tests existence at open time, without a stat/open race.
    const uri = pathToFileURL(file);
    uri.searchParams.set("mode", "rw");
    filename = uri.href;
  }
  const db = new Database(filename, {
    open: false,
    readOnly: options.readonly ?? false,
    timeout: options.timeout ?? 5000
  });
  // isTransaction and the busy timeout option arrived in Node 22.16.
  if (!("isTransaction" in db)) throw unsupported();
  db.open();

  const wrapper = {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        run: (...params: SQLInputValue[]) => statement.run(...params),
        get: (...params: SQLInputValue[]) => {
          const row = statement.get(...params);
          return row === undefined ? undefined : { ...row };
        },
        all: (...params: SQLInputValue[]) => statement.all(...params).map(row => ({ ...row }))
      };
    },
    get inTransaction() {
      return db.isOpen && db.isTransaction;
    },
    get open() {
      return db.isOpen;
    },
    exec(sql: string) {
      db.exec(sql);
      return wrapper;
    },
    pragma(source: string) {
      return wrapper.prepare(`PRAGMA ${source}`).all();
    },
    close() {
      db.close();
      return wrapper;
    }
  };
  return wrapper as unknown as SqliteDatabase;
}

interface BunStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  finalize(): void;
}

interface BunDatabase {
  readonly inTransaction: boolean;
  prepare(sql: string): BunStatement;
  exec(sql: string): void;
  close(): void;
}

type BunDatabaseConstructor = new (file: string, options?: number | {
  strict?: boolean; readonly?: boolean; readwrite?: boolean; create?: boolean;
}) => BunDatabase;

// bun:sqlite returns null for a missing row where better-sqlite3 returns
// undefined, and takes `PRAGMA` through exec/query rather than pragma().
//
// bun:sqlite also defers closing while any prepared statement is alive, so the
// file stays open (and locked on Windows) until collection. Track statements
// weakly and finalize the survivors on close, releasing the file at once as
// better-sqlite3 does.
export function wrapBunDatabase(db: BunDatabase): SqliteDatabase {
  const live = new Set<WeakRef<BunStatement>>();
  let open = true;
  const collected = new FinalizationRegistry<WeakRef<BunStatement>>((ref) => live.delete(ref));
  const prepare = (sql: string) => {
    const statement = db.prepare(sql);
    const ref = new WeakRef(statement);
    live.add(ref);
    collected.register(statement, ref);
    return {
      run: (...params: unknown[]) => {
        const result = statement.run(...params);
        return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
      },
      get: (...params: unknown[]) => statement.get(...params) ?? undefined,
      all: (...params: unknown[]) => statement.all(...params)
    };
  };
  const wrapper = {
    prepare,
    get inTransaction() {
      return db.inTransaction;
    },
    // TalkingStickService.close() closes only an open database.
    get open() {
      return open;
    },
    exec(sql: string) {
      db.exec(sql);
      return wrapper;
    },
    pragma(source: string) {
      const statement = db.prepare(`PRAGMA ${source}`);
      try {
        return statement.all();
      } finally {
        statement.finalize();
      }
    },
    close() {
      for (const ref of live) ref.deref()?.finalize();
      live.clear();
      db.close();
      open = false;
      return wrapper;
    }
  };
  return wrapper as unknown as SqliteDatabase;
}
