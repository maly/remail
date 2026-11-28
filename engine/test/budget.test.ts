import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBudget, type EngineBudget } from '../src/budget.ts';
import { openDb, type EngineDb } from '../src/db.ts';
import { isEngineError } from '../src/errors.ts';
import { recover } from '../src/instance.ts';
import { FakeClock } from './fakes/fakeClock.ts';
import { defer, tempDir } from './fakes/tmp.ts';

type T = { after(fn: () => void): void };
const USD = 1_000_000;

function setup(t: T, start = '2026-11-26T10:00:00Z', path?: string) {
  const db = openDb(path ?? join(tempDir(t), 'engine.db'));
  defer(t, () => db.close());
  const clock = new FakeClock(start);
  const budget = createBudget({ db, clock, bootId: 'boot-1', capMicro: 5 * USD, targetMicro: 2 * USD });
  return { db, clock, budget };
}

function reserveOk(budget: EngineBudget, kind: 'editor' | 'segmenter' | 'jev' | 'rerun', micro: number) {
  const r = budget.reserve(kind, micro);
  assert.ok(r.ok, `reservation of ${micro} µUSD should pass`);
  return r;
}

test('committed = settled actual + unknown reserved (same day) + open reserved (any day)', (t) => {
  const { budget, clock } = setup(t);
  const a = reserveOk(budget, 'editor', 300_000);
  const b = reserveOk(budget, 'segmenter', 50_000);
  const c = reserveOk(budget, 'jev', 10_000);
  reserveOk(budget, 'jev', 7_000);                        // stays open
  assert.equal(budget.committed('2026-11-26'), 367_000);
  budget.settle(a.id, 120_000, 'billed');                 // actual replaces reservation
  budget.settle(b.id, 0, 'zero');
  budget.settle(c.id, null, null);                        // unknown keeps the reservation
  assert.equal(budget.committed('2026-11-26'), 120_000 + 0 + 10_000 + 7_000);
  assert.equal(budget.today().committedUsd, 0.137);

  // Next Prague day: only the still-open reservation carries over.
  clock.set('2026-11-27T10:00:00Z');
  assert.equal(budget.today().day, '2026-11-27');
  assert.equal(budget.committed('2026-11-27'), 7_000);
});

test('cap: 4.95 USD unknown denies the editor, small Jev still fits, sync is unaffected', (t) => {
  const { budget, db } = setup(t);
  const big = reserveOk(budget, 'jev', 4_950_000);
  budget.settle(big.id, null, null);
  const denied = budget.reserve('editor', 56_448 + 200_000);
  assert.deepEqual(denied, { ok: false, committed: 4_950_000, cap: 5 * USD });
  assert.equal(db.get<{ n: number }>('SELECT count(*) AS n FROM budget_ledger')?.n, 1, 'denial writes no row');
  reserveOk(budget, 'jev', 50_000);                       // exactly at the cap is allowed
  assert.equal(budget.reserve('jev', 1).ok, false);
});

test('overTarget above 2 USD and overrun when actual exceeds the reservation', (t) => {
  const { budget, db } = setup(t);
  const r = reserveOk(budget, 'editor', 2 * USD);
  assert.equal(budget.today().overTarget, false, 'exactly at target is not over');
  budget.settle(r.id, 2_100_000, 'computed');
  const dto = budget.today();
  assert.deepEqual(dto, { day: '2026-11-26', committedUsd: 2.1, targetUsd: 2, capUsd: 5, overTarget: true, overrun: true });
  assert.equal(db.get<{ overrun: number }>('SELECT overrun FROM budget_ledger WHERE id = ?', r.id)?.overrun, 1);
});

test('settle validates arguments and only settles open reservations', (t) => {
  const { budget } = setup(t);
  const r = reserveOk(budget, 'jev', 100);
  assert.throws(() => budget.settle(r.id, 5, null), (e) => isEngineError(e, 'bad_request'));
  assert.throws(() => budget.settle(r.id, 5, 'zero'), (e) => isEngineError(e, 'bad_request'));
  assert.throws(() => budget.reserve('jev', -1), (e) => isEngineError(e, 'bad_request'));
  budget.settle(r.id, 80, 'billed');
  assert.throws(() => budget.settle(r.id, 80, 'billed'), (e) => isEngineError(e, 'conflict'));
  assert.throws(() => budget.settle(9999, null, null), (e) => isEngineError(e, 'conflict'));
  // Fractional estimates round up (upper bound).
  const f = reserveOk(budget, 'jev', 10.2);
  assert.equal(budget.committed('2026-11-26'), 80 + 11);
  budget.settle(f.id, null, null);
});

test('unknown counts only in its own day; open from yesterday counts today', (t) => {
  const { budget, clock } = setup(t, '2026-11-26T22:30:00Z');  // 23:30 in Prague
  const unknown = reserveOk(budget, 'jev', 3 * USD);
  budget.settle(unknown.id, null, null);
  const open = reserveOk(budget, 'editor', 1 * USD);
  assert.equal(open.day, '2026-11-26');
  clock.set('2026-11-26T23:00:00Z');                          // Prague midnight
  assert.equal(budget.today().day, '2026-11-27');
  assert.equal(budget.committed('2026-11-27'), 1 * USD);
  reserveOk(budget, 'editor', 4 * USD);                        // 1 open + 4 = 5 → allowed
  assert.equal(budget.reserve('jev', 1).ok, false);
  budget.settle(open.id, 500_000, 'billed');                // settles into its own day (26th)
  // Day 26 = its unknown 3 + settled 0.5 + the 4 USD still open (open counts in every day).
  assert.equal(budget.committed('2026-11-26'), 3 * USD + 500_000 + 4 * USD);
  assert.equal(budget.committed('2026-11-27'), 4 * USD);
});

test('budget day boundary follows Prague midnight on both DST days', (t) => {
  const { budget, clock } = setup(t, '2026-03-29T21:59:59.000Z');
  assert.equal(reserveOk(budget, 'jev', 1).day, '2026-03-29');
  clock.set('2026-03-29T22:00:00Z');
  assert.equal(reserveOk(budget, 'jev', 1).day, '2026-03-30');
  clock.set('2026-10-25T22:59:59Z');
  assert.equal(reserveOk(budget, 'jev', 1).day, '2026-10-25');
  clock.set('2026-10-25T23:00:00Z');
  assert.equal(reserveOk(budget, 'jev', 1).day, '2026-10-26');
});

test('two connections reserving concurrently cannot overshoot the cap', (t) => {
  const path = join(tempDir(t), 'engine.db');
  const a = setup(t, '2026-11-26T10:00:00Z', path);
  const b = setup(t, '2026-11-26T10:00:00Z', path);
  assert.equal(a.budget.reserve('editor', 3 * USD).ok, true);
  assert.deepEqual(b.budget.reserve('editor', 3 * USD), { ok: false, committed: 3 * USD, cap: 5 * USD });

  // While one connection holds the write lock, the other cannot slip a reservation in.
  const c = openDb(path, { busyTimeoutMs: 0 });
  defer(t, () => c.close());
  const cBudget = createBudget({ db: c, clock: new FakeClock('2026-11-26T10:00:00Z'), bootId: 'boot-c',
    capMicro: 5 * USD, targetMicro: 2 * USD });
  a.db.tx(() => {
    assert.throws(() => cBudget.reserve('jev', 1), /locked|busy/i);
    a.db.run("INSERT INTO budget_ledger (day, kind, reserved_micro, status, boot_id, created_at) VALUES ('2026-11-26', 'jev', 2000000, 'open', 'x', 0)");
  });
  assert.equal(cBudget.reserve('jev', 1).ok, false);
});

test('restart recovery turns open reservations into unknown that stay counted', (t) => {
  const { budget, db, clock } = setup(t);
  reserveOk(budget, 'editor', 1 * USD);
  const counts = recover(db, 'boot-2', clock.now());
  assert.equal(counts.reservations, 1);
  assert.equal(db.get<{ status: string }>('SELECT status FROM budget_ledger')?.status, 'unknown');
  assert.equal(budget.committed('2026-11-26'), 1 * USD);
  clock.set('2026-11-27T10:00:00Z');
  assert.equal(budget.committed('2026-11-27'), 0, 'unknown does not leak into the next day');
});
