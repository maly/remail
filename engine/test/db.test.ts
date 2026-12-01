import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  SCHEMA_VERSION, SQLITE_CONSTRAINT_UNIQUE, errcode, getMeta, isUniqueViolation, openDb, setMeta, type EngineDb,
} from '../src/db.ts';
import { defer, tempDir } from './fakes/tmp.ts';

type T = { after(fn: () => void): void };

function open(t: T): EngineDb {
  const db = openDb(join(tempDir(t), 'engine.db'));
  defer(t, () => db.close());
  return db;
}

function insertBuild(db: EngineDb, status: string) {
  return db.run(
    "INSERT INTO builds (trigger, status, phase, boot_id, started_at, deadline_at) VALUES ('adhoc', ?, 'sync', 'b', 0, 600000)",
    status,
  );
}

function insertMessage(db: EngineDb, account: string, state: string) {
  return db.run(
    `INSERT INTO messages (account, gmail_id, internal_date, ingested_at, ingest_via, state, state_at)
     VALUES (?, 'm1', 0, 0, 'history', ?, 0)`,
    account, state,
  );
}

test('migration creates schema v11 with WAL, FULL sync and foreign keys', (t) => {
  const db = open(t);
  assert.equal(SCHEMA_VERSION, 11);
  assert.equal(db.schemaVersion, 11);
  assert.equal(db.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode, 'wal');
  assert.equal(db.get<{ synchronous: number }>('PRAGMA synchronous')?.synchronous, 2);
  assert.equal(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys, 1);
  const tables = db.all<{ name: string; strict: number }>(
    "SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  assert.deepEqual(tables.map((r) => r.name), [
    'accounts', 'bootstrap', 'bootstrap_marks', 'budget_ledger', 'build_accounts', 'build_messages', 'build_skipped', 'builds',
    'calibration_proposal_feedback', 'calibration_proposals', 'calibration_runs', 'calibration_verdicts', 'done_op_messages', 'done_ops',
    'explanations', 'feedback', 'item_numbers', 'jev_results', 'message_content', 'message_unsubscribe', 'messages', 'meta', 'model_calls',
    'policy_version_proposals', 'policy_versions', 'reruns', 'research', 'research_ledger',
    'research_turns', 'saved_items', 'schedule_slots', 'segmentations',
  ]);
  assert.ok(tables.every((r) => r.strict === 1), 'all tables are STRICT');
});

test('reopening is idempotent and a newer schema is refused', (t) => {
  const path = join(tempDir(t), 'engine.db');
  const a = openDb(path);
  setMeta(a, 'probe', { x: 1 });
  a.close();
  const b = openDb(path);
  assert.equal(b.schemaVersion, 11);
  assert.deepEqual(getMeta(b, 'probe'), { x: 1 });
  b.run("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
  b.close();
  assert.throws(() => openDb(path), /newer than this engine/);
});

test('STRICT, CHECK, FOREIGN KEY and UNIQUE constraints are enforced', (t) => {
  const db = open(t);
  // STRICT: text into an INTEGER column
  assert.throws(() => db.run(
    "INSERT INTO budget_ledger (day, kind, reserved_micro, status, boot_id, created_at) VALUES ('d', 'jev', 'abc', 'open', 'b', 0)"),
    /cannot store TEXT value in INTEGER column/);
  // CHECK: unknown enum value
  assert.throws(() => db.run(
    "INSERT INTO budget_ledger (day, kind, reserved_micro, status, boot_id, created_at) VALUES ('d', 'other', 1, 'open', 'b', 0)"),
    /CHECK constraint failed/);
  // FOREIGN KEY: message of an unknown account
  assert.throws(() => insertMessage(db, 'nobody@example.com', 'pending'), /FOREIGN KEY constraint failed/);
  // CHECK: 'processed' requires processed_build
  db.run("INSERT INTO accounts (account) VALUES ('a@example.com')");
  assert.throws(() => insertMessage(db, 'a@example.com', 'processed'), /CHECK constraint failed/);
  // CHECK: feedback 'missing' needs source_ref and no item_id
  const b = insertBuild(db, 'failed').lastInsertRowid;
  assert.throws(() => db.run(
    `INSERT INTO feedback (build_id, type, item_id, config_sha256, input_sha256, output_sha256, view_sha256, created_at)
     VALUES (?, 'missing', 'stalo_se.0', 'c', 'i', 'o', 'v', 0)`, b), /CHECK constraint failed/);
  // UNIQUE: identity is (account, gmail_id)
  insertMessage(db, 'a@example.com', 'pending');
  assert.throws(() => insertMessage(db, 'a@example.com', 'pending'), (e) => isUniqueViolation(e));
});

test('build lock: a second building row violates the partial unique index (2067)', (t) => {
  const db = open(t);
  insertBuild(db, 'building');
  let err: unknown;
  try {
    insertBuild(db, 'building');
  } catch (e) {
    err = e;
  }
  assert.equal(errcode(err), SQLITE_CONSTRAINT_UNIQUE);
  // Finished builds do not hold the lock.
  insertBuild(db, 'failed');
  insertBuild(db, 'published');
  db.run("UPDATE builds SET status = 'failed' WHERE status = 'building'");
  insertBuild(db, 'building');
  assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM builds WHERE status = 'building'")?.n, 1);
});

test('tx commits, rolls back on exception, nests with savepoints and rejects async functions', (t) => {
  const db = open(t);
  const accounts = () => db.all<{ account: string }>('SELECT account FROM accounts ORDER BY account').map((r) => r.account);
  db.tx(() => db.run("INSERT INTO accounts (account) VALUES ('a')"));
  assert.deepEqual(accounts(), ['a']);

  assert.throws(() => db.tx(() => {
    db.run("INSERT INTO accounts (account) VALUES ('b')");
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(accounts(), ['a']);
  assert.equal(db.inTransaction, false);

  db.tx(() => {
    db.run("INSERT INTO accounts (account) VALUES ('c')");
    assert.throws(() => db.tx(() => {
      db.run("INSERT INTO accounts (account) VALUES ('d')");
      throw new Error('inner');
    }), /inner/);
    db.tx(() => db.run("INSERT INTO accounts (account) VALUES ('e')"));
  });
  assert.deepEqual(accounts(), ['a', 'c', 'e']);

  assert.throws(() => db.tx(async () => {
    db.run("INSERT INTO accounts (account) VALUES ('f')");
  }), /synchronous/);
  assert.deepEqual(accounts(), ['a', 'c', 'e']);
  assert.equal(db.inTransaction, false);
});

test('a committed transaction is visible to another connection', (t) => {
  const path = join(tempDir(t), 'engine.db');
  const db = openDb(path);
  defer(t, () => db.close());
  db.tx(() => db.run("INSERT INTO accounts (account) VALUES ('a')"));
  const other = new DatabaseSync(path, { readOnly: true });
  defer(t, () => other.close());
  assert.equal((other.prepare('SELECT count(*) AS n FROM accounts').get() as { n: number }).n, 1);
});

test('schema v3: reruns carry the mode (rerun | rebuild) and the rebuild input; existing rows default to rerun', (t) => {
  const db = open(t);
  const cols = db.all<{ name: string; dflt_value: string | null }>("SELECT name, dflt_value FROM pragma_table_info('reruns')");
  for (const c of ['mode', 'input_sha256', 'config_sha256', 'timings_json']) assert.ok(cols.some((x) => x.name === c), c);
  assert.equal(cols.find((x) => x.name === 'mode')?.dflt_value, "'rerun'");
});

test('migration v6 → v7 rebuilds budget_ledger and model_calls with the explain kind, keeping rows, ids and references', (t) => {
  const path = join(tempDir(t), 'engine.db');
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys = ON');
  for (const f of ['schema.sql', 'schema_v2.sql', 'schema_v3.sql', 'schema_v4.sql', 'schema_v5.sql', 'schema_v6.sql']) {
    raw.exec(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'));
  }
  raw.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '6')");
  raw.exec(`INSERT INTO budget_ledger (id, day, kind, reserved_micro, actual_micro, status, cost_source, boot_id, created_at, settled_at)
    VALUES (7, '2026-11-26', 'editor', 900, 120, 'settled', 'billed', 'b', 1, 2)`);
  raw.exec(`INSERT INTO model_calls (id, kind, provider, model, endpoint, config_sha256, status, boot_id, started_at, budget_id, cost_micro)
    VALUES (11, 'editor', 'openrouter', 'm', 'e', 'c', 'ok', 'b', 1, 7, 120)`);
  raw.exec(`INSERT INTO builds (id, trigger, status, phase, boot_id, started_at, deadline_at, editor_call_id)
    VALUES (3, 'adhoc', 'failed', 'done', 'b', 0, 1, 11)`);
  raw.exec("INSERT INTO segmentations (input_sha256, config_sha256, status, blocks, call_id, created_at) VALUES ('i', 'c', 'error', 1, 11, 1)");
  raw.close();

  const db = openDb(path);
  try {
    assert.equal(db.schemaVersion, 11);
    assert.equal(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys, 1);
    assert.deepEqual({ ...db.get<object>('SELECT id, kind, reserved_micro, actual_micro, status, cost_source FROM budget_ledger') },
      { id: 7, kind: 'editor', reserved_micro: 900, actual_micro: 120, status: 'settled', cost_source: 'billed' });
    assert.deepEqual({ ...db.get<object>('SELECT id, kind, budget_id, cost_micro FROM model_calls') }, { id: 11, kind: 'editor', budget_id: 7, cost_micro: 120 });
    assert.equal(db.all('PRAGMA foreign_key_check').length, 0);
    // References into the rebuilt tables still resolve and are still enforced.
    assert.equal(db.get<{ c: number }>('SELECT editor_call_id AS c FROM builds WHERE id = 3')!.c, 11);
    assert.throws(() => db.run("UPDATE builds SET editor_call_id = 999 WHERE id = 3"), /FOREIGN KEY/);
    // The new kind is accepted, an unknown one still refused.
    db.run("INSERT INTO budget_ledger (day, kind, reserved_micro, status, boot_id, created_at) VALUES ('d', 'explain', 1, 'open', 'b', 1)");
    db.run("INSERT INTO model_calls (kind, provider, model, endpoint, config_sha256, status, boot_id, started_at) VALUES ('explain', 'p', 'm', 'e', 'c', 'started', 'b', 1)");
    assert.throws(() => db.run("INSERT INTO model_calls (kind, provider, model, endpoint, config_sha256, status, boot_id, started_at) VALUES ('other', 'p', 'm', 'e', 'c', 'started', 'b', 1)"), /CHECK/);
    const idx = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('budget_day', 'calls_kind_time') ORDER BY name");
    assert.deepEqual(idx.map((r) => r.name), ['budget_day', 'calls_kind_time']);
    assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE sql LIKE '%_v7%'")!.n, 0);
  } finally {
    db.close();
  }
});

test('migration v10 → v11: done_ops gain kind (item | message), item rows keep their ids and messages', (t) => {
  const path = join(tempDir(t), 'engine.db');
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys = ON');
  for (const f of ['schema.sql', ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map((v) => `schema_v${v}.sql`)]) {
    raw.exec(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'));
  }
  raw.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '10')");
  raw.exec(`INSERT INTO builds (id, trigger, status, phase, boot_id, started_at, deadline_at) VALUES (3, 'adhoc', 'published', 'done', 'b', 0, 1)`);
  raw.exec(`INSERT INTO done_ops (id, build_id, item_id, status, created_at, updated_at) VALUES (5, 3, 'potrebuje.1', 'done', 1, 2)`);
  raw.exec(`INSERT INTO done_op_messages (op_id, ref, account, gmail_id, had_inbox, archive, updated_at) VALUES (5, '#1', 'a@x', 'g1', 1, 'removed', 2)`);
  raw.close();

  const db = openDb(path);
  try {
    assert.equal(db.schemaVersion, 11);
    assert.deepEqual({ ...db.get<object>('SELECT id, kind, build_id, item_id, account, gmail_id, status FROM done_ops') },
      { id: 5, kind: 'item', build_id: 3, item_id: 'potrebuje.1', account: null, gmail_id: null, status: 'done' });
    assert.equal(db.get<{ n: number }>('SELECT count(*) AS n FROM done_op_messages WHERE op_id = 5')!.n, 1);
    assert.equal(db.all('PRAGMA foreign_key_check').length, 0);
    // A message operation names its message and nothing of an item; an item operation the other way round.
    db.run("INSERT INTO done_ops (kind, account, gmail_id, status, created_at, updated_at) VALUES ('message', 'a@x', 'g2', 'done', 1, 1)");
    assert.throws(() => db.run("INSERT INTO done_ops (kind, status, created_at, updated_at) VALUES ('message', 'done', 1, 1)"), /CHECK/);
    assert.throws(() => db.run("INSERT INTO done_ops (kind, build_id, item_id, account, gmail_id, status, created_at, updated_at) VALUES ('item', 3, 'x.1', 'a@x', 'g3', 'done', 1, 1)"), /CHECK/);
    // At most one active operation per message and per item.
    assert.throws(() => db.run("INSERT INTO done_ops (kind, account, gmail_id, status, created_at, updated_at) VALUES ('message', 'a@x', 'g2', 'partial', 1, 1)"), /UNIQUE/);
    db.run("INSERT INTO done_ops (kind, account, gmail_id, status, created_at, updated_at) VALUES ('message', 'a@x', 'g1', 'done', 1, 1)");
    assert.throws(() => db.run("INSERT INTO done_ops (kind, build_id, item_id, status, created_at, updated_at) VALUES ('item', 3, 'potrebuje.1', 'archiving', 1, 1)"), /UNIQUE/);
    assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE sql LIKE '%_v11%'")!.n, 0);
  } finally {
    db.close();
  }
});
