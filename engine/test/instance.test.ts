import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb, getMeta, setMeta, type EngineDb } from '../src/db.ts';
import { isEngineError } from '../src/errors.ts';
import { HEARTBEAT_INTERVAL_MS, TAKEOVER_WAIT_MS, createInstance } from '../src/instance.ts';
import { FakeClock } from './fakes/fakeClock.ts';
import { defer, tempDir } from './fakes/tmp.ts';

type T = { after(fn: () => void): void };

function openTemp(t: T): { db: EngineDb; path: string } {
  const path = join(tempDir(t), 'engine.db');
  const db = openDb(path);
  defer(t, () => db.close());
  return { db, path };
}

// Leaves rows behind exactly as a crashed process would.
function seedInFlight(db: EngineDb, bootId: string) {
  db.run(`INSERT INTO budget_ledger (day, kind, reserved_micro, status, boot_id, created_at)
          VALUES ('2026-11-26', 'editor', 500000, 'open', ?, 0)`, bootId);
  const budgetId = db.run(`INSERT INTO budget_ledger (day, kind, reserved_micro, actual_micro, status, cost_source, boot_id, created_at)
          VALUES ('2026-11-26', 'jev', 10, 5, 'settled', 'billed', ?, 0)`, bootId).lastInsertRowid;
  const buildId = db.run(`INSERT INTO builds (trigger, status, phase, boot_id, started_at, deadline_at)
          VALUES ('scheduled', 'building', 'editor', ?, 0, 600000)`, bootId).lastInsertRowid;
  db.run(`INSERT INTO builds (trigger, status, phase, boot_id, started_at, deadline_at, finished_at, published_at)
          VALUES ('adhoc', 'published', 'done', ?, 0, 600000, 1, 1)`, bootId);
  db.run(`INSERT INTO model_calls (kind, build_id, provider, model, endpoint, config_sha256, status, boot_id, started_at)
          VALUES ('editor', ?, 'openrouter', 'm', 'e', 'c', 'started', ?, 0)`, buildId, bootId);
  db.run(`INSERT INTO model_calls (kind, provider, model, endpoint, config_sha256, status, boot_id, started_at, finished_at, budget_id)
          VALUES ('jev', 'typesafe', 'jev', 'e', 'c', 'ok', ?, 0, 1, ?)`, bootId, budgetId);
}

test('start recovers in-flight work of a previous boot and releases the build lock', async (t) => {
  const { db } = openTemp(t);
  seedInFlight(db, 'old-boot');
  const clock = new FakeClock('2026-11-26T10:00:00Z');
  const inst = createInstance({ db, clock, bootId: 'new-boot' });
  const r = await inst.start();
  defer(t, () => inst.stop());
  assert.deepEqual(r, { waitedMs: 0, recovered: { builds: 1, calls: 1, reservations: 1 } });

  assert.deepEqual(db.all('SELECT status, fail_reason, finished_at FROM builds ORDER BY id').map((x) => ({ ...x as object })), [
    { status: 'failed', fail_reason: 'interrupted', finished_at: clock.now() },
    { status: 'published', fail_reason: null, finished_at: 1 },
  ]);
  assert.deepEqual(db.all<{ status: string }>('SELECT status FROM model_calls ORDER BY id').map((x) => x.status), ['interrupted', 'ok']);
  assert.deepEqual(db.all<{ status: string }>('SELECT status FROM budget_ledger ORDER BY id').map((x) => x.status), ['unknown', 'settled']);
  // The lock is free again.
  db.run(`INSERT INTO builds (trigger, status, phase, boot_id, started_at, deadline_at) VALUES ('adhoc', 'building', 'sync', 'new-boot', 0, 1)`);
  assert.deepEqual(getMeta(db, 'instance'), { bootId: 'new-boot', heartbeatAt: Date.parse('2026-11-26T10:00:00Z') });
});

test('heartbeat refreshes every 10 s and stop releases the claim', async (t) => {
  const { db } = openTemp(t);
  const clock = new FakeClock('2026-11-26T10:00:00Z');
  const inst = createInstance({ db, clock, bootId: 'me' });
  await inst.start();
  clock.advance(HEARTBEAT_INTERVAL_MS * 3);
  assert.equal(getMeta<{ heartbeatAt: number }>(db, 'instance')?.heartbeatAt, clock.now());
  inst.stop();
  assert.equal(getMeta(db, 'instance'), undefined);
  assert.equal(clock.pendingTimers, 0);
});

test('a second instance waits on a fresh heartbeat and refuses when the owner is alive', async (t) => {
  const { db, path } = openTemp(t);
  const clock = new FakeClock('2026-11-26T10:00:00Z');
  const owner = createInstance({ db, clock, bootId: 'owner' });
  await owner.start();
  defer(t, () => owner.stop());
  seedInFlight(db, 'owner');

  const db2 = openDb(path);
  defer(t, () => db2.close());
  const second = createInstance({ db: db2, clock, bootId: 'second' });
  const pending = second.start();
  clock.advance(TAKEOVER_WAIT_MS);                         // owner beats meanwhile (every 10 s)
  await assert.rejects(pending, (e) => isEngineError(e, 'conflict'));
  // The owner's in-flight rows were not touched.
  assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM builds WHERE status = 'building'")?.n, 1);
  assert.equal(getMeta<{ bootId: string }>(db, 'instance')?.bootId, 'owner');
});

test('a second instance takes over after 35 s when the fresh heartbeat stops moving', async (t) => {
  const { db } = openTemp(t);
  const clock = new FakeClock('2026-11-26T10:00:00Z');
  setMeta(db, 'instance', { bootId: 'crashed', heartbeatAt: clock.now() - 5_000 });  // crashed 5 s ago
  seedInFlight(db, 'crashed');
  let lost = false;
  const inst = createInstance({ db, clock, bootId: 'next', onLost: () => { lost = true; } });
  const pending = inst.start();
  clock.advance(TAKEOVER_WAIT_MS);
  const r = await pending;
  defer(t, () => inst.stop());
  assert.equal(r.waitedMs, TAKEOVER_WAIT_MS);
  assert.deepEqual(r.recovered, { builds: 1, calls: 1, reservations: 1 });
  assert.equal(getMeta<{ bootId: string }>(db, 'instance')?.bootId, 'next');

  // Someone else claims the DB → the next heartbeat reports the loss and stops beating.
  setMeta(db, 'instance', { bootId: 'intruder', heartbeatAt: clock.now() });
  clock.advance(HEARTBEAT_INTERVAL_MS);
  assert.equal(lost, true);
  assert.equal(clock.pendingTimers, 0);
});

test('a stale heartbeat (older than 30 s) is taken over without waiting', async (t) => {
  const { db } = openTemp(t);
  const clock = new FakeClock('2026-11-26T10:00:00Z');
  setMeta(db, 'instance', { bootId: 'old', heartbeatAt: clock.now() - 31_000 });
  const inst = createInstance({ db, clock, bootId: 'new' });
  const r = await inst.start();
  defer(t, () => inst.stop());
  assert.equal(r.waitedMs, 0);
});
