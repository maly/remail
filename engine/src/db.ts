import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Db, SqlValue } from './types.ts';

// Thin wrapper over node:sqlite (the only file that knows the driver, see architecture §2).
// WAL + synchronous=FULL: a committed transaction survives a process or power crash.

export const SQLITE_BUSY = 5;
export const SQLITE_CONSTRAINT_UNIQUE = 2067;

// rebuild: the migration rebuilds tables that other tables reference (SQLite's documented procedure for changing a
// constraint): it runs with foreign keys off and commits only when PRAGMA foreign_key_check finds nothing.
interface Migration { version: number; sql: () => string; rebuild?: true }

// Append-only. Never edit an applied migration; add a new version instead.
const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: () => readFileSync(new URL('./schema.sql', import.meta.url), 'utf8') },
  { version: 2, sql: () => readFileSync(new URL('./schema_v2.sql', import.meta.url), 'utf8') },
  { version: 3, sql: () => readFileSync(new URL('./schema_v3.sql', import.meta.url), 'utf8') },
  { version: 4, sql: () => readFileSync(new URL('./schema_v4.sql', import.meta.url), 'utf8') },
  { version: 5, sql: () => readFileSync(new URL('./schema_v5.sql', import.meta.url), 'utf8') },
  { version: 6, sql: () => readFileSync(new URL('./schema_v6.sql', import.meta.url), 'utf8') },
  { version: 7, sql: () => readFileSync(new URL('./schema_v7.sql', import.meta.url), 'utf8'), rebuild: true },
  { version: 8, sql: () => readFileSync(new URL('./schema_v8.sql', import.meta.url), 'utf8') },
  { version: 9, sql: () => readFileSync(new URL('./schema_v9.sql', import.meta.url), 'utf8'), rebuild: true },
  { version: 10, sql: () => readFileSync(new URL('./schema_v10.sql', import.meta.url), 'utf8') },
  { version: 11, sql: () => readFileSync(new URL('./schema_v11.sql', import.meta.url), 'utf8'), rebuild: true },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export interface OpenDbOptions {
  busyTimeoutMs?: number;
}

export interface EngineDb extends Db {
  readonly path: string;
  readonly schemaVersion: number;
  readonly inTransaction: boolean;
  exec(sql: string): void;            // raw multi-statement SQL (migrations, tests)
}

export function errcode(e: unknown): number | undefined {
  const c = (e as { errcode?: unknown } | null)?.errcode;
  return typeof c === 'number' ? c : undefined;
}

export const isUniqueViolation = (e: unknown): boolean => errcode(e) === SQLITE_CONSTRAINT_UNIQUE;
export const isBusy = (e: unknown): boolean => errcode(e) === SQLITE_BUSY;

function isThenable(v: unknown): boolean {
  return typeof (v as { then?: unknown } | null)?.then === 'function';
}

export function openDb(path: string, o: OpenDbOptions = {}): EngineDb {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const raw = new DatabaseSync(path);
  const stmts = new Map<string, StatementSync>();
  let depth = 0;

  const prepare = (sql: string): StatementSync => {
    let s = stmts.get(sql);
    if (!s) {
      s = raw.prepare(sql);
      stmts.set(sql, s);
    }
    return s;
  };

  try {
    raw.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(o.busyTimeoutMs ?? 5000))}`);
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec('PRAGMA synchronous = FULL');
    raw.exec('PRAGMA foreign_keys = ON');
  } catch (e) {
    raw.close();
    throw e;
  }

  const db: EngineDb = {
    path,
    get schemaVersion() {
      return readVersion(db);
    },
    get inTransaction() {
      return depth > 0;
    },

    exec(sql) {
      raw.exec(sql);
    },

    // Outermost call: BEGIN IMMEDIATE (takes the write lock up front, so read-check-write is atomic
    // across connections). Nested calls use savepoints. Any exception rolls back and is rethrown.
    tx<T>(fn: () => T): T {
      const level = depth;
      raw.exec(level === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT sp${level}`);
      depth++;
      let result: T;
      try {
        result = fn();
        if (isThenable(result)) throw new Error('Db.tx: fn must be synchronous');
      } catch (e) {
        depth--;
        try {
          raw.exec(level === 0 ? 'ROLLBACK' : `ROLLBACK TO sp${level}; RELEASE sp${level}`);
        } catch {
          // The original error matters more than a failed rollback (SQLite may have rolled back already).
        }
        throw e;
      }
      try {
        raw.exec(level === 0 ? 'COMMIT' : `RELEASE sp${level}`);
      } catch (e) {
        try {
          raw.exec(level === 0 ? 'ROLLBACK' : `ROLLBACK TO sp${level}; RELEASE sp${level}`);
        } catch {
          // see above
        }
        throw e;
      } finally {
        depth--;
      }
      return result;
    },

    get<R>(sql: string, ...p: SqlValue[]): R | undefined {
      return prepare(sql).get(...p) as R | undefined;
    },

    all<R>(sql: string, ...p: SqlValue[]): R[] {
      return prepare(sql).all(...p) as R[];
    },

    run(sql, ...p) {
      const r = prepare(sql).run(...p);
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    },

    close() {
      stmts.clear();
      if (raw.isOpen) raw.close();
    },
  };

  try {
    migrate(db);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

function readVersion(db: EngineDb): number {
  const t = db.get<{ n: number }>(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
  );
  if (!t?.n) return 0;
  const row = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'");
  return row ? Number(row.value) : 0;
}

function migrate(db: EngineDb): void {
  const current = readVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(`database schema ${current} is newer than this engine (${SCHEMA_VERSION})`);
  }
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    // PRAGMA foreign_keys is a no-op inside a transaction: switched outside it, and always back on.
    if (m.rebuild) db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.tx(() => {
        db.exec(m.sql());
        if (m.rebuild && db.all('PRAGMA foreign_key_check').length > 0) {
          throw new Error(`schema migration ${m.version}: foreign key check failed`);
        }
        db.run(
          "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          String(m.version),
        );
      });
    } finally {
      if (m.rebuild) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

// Small JSON helpers for the key/value `meta` table.
export function getMeta<T>(db: Db, key: string): T | undefined {
  const row = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key);
  return row ? (JSON.parse(row.value) as T) : undefined;
}

export function setMeta(db: Db, key: string, value: unknown): void {
  db.run(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    key,
    JSON.stringify(value),
  );
}
