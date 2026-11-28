import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventBus } from '../src/events.ts';
import { createScheduler, latestSlot, nextSlotAfter, nextRetry, RETRY_AFTER_MS } from '../src/scheduler.ts';
import { SYNC_RETRY_MS } from '../src/edition/build.ts';
import type { ServerEvent } from '../src/types.ts';
import { FakeClock } from './fakes/fakeClock.ts';
import { A, at, edition, flush, item, resolveBootstrap, testEngine } from './harness.ts';

// Scheduler (§14 Automatické / ad hoc spuštění): 07:00 and 15:00 Europe/Prague across both DST changes of 2026,
// ad hoc builds never shift the schedule, an empty delta gives no edition, a busy slot is recorded and never retried,
// a restart never repeats a slot.

type Slot = { slot_utc: number; label: string; outcome: string; build_id: number | null };
const slots = (env: ReturnType<typeof testEngine>) => env.s.db.all<Slot>('SELECT * FROM schedule_slots ORDER BY slot_utc');
const iso = (ms: number) => new Date(ms).toISOString();

test('slot computation across DST: 29. 3. 2026 (CET→CEST) and 25. 10. 2026 (CEST→CET)', () => {
  assert.equal(iso(nextSlotAfter(at('2026-03-28T20:00:00Z')).utc), '2026-03-29T05:00:00.000Z');   // 07:00 CEST
  assert.equal(iso(nextSlotAfter(at('2026-03-28T05:00:00Z')).utc), '2026-03-28T06:00:00.000Z');   // 07:00 CET
  assert.equal(iso(nextSlotAfter(at('2026-03-29T05:00:00Z')).utc), '2026-03-29T13:00:00.000Z');   // 15:00 CEST
  assert.equal(iso(nextSlotAfter(at('2026-10-24T20:00:00Z')).utc), '2026-10-25T06:00:00.000Z');   // 07:00 CET
  assert.equal(iso(nextSlotAfter(at('2026-10-24T04:00:00Z')).utc), '2026-10-24T05:00:00.000Z');   // 07:00 CEST
  assert.equal(nextSlotAfter(at('2026-10-25T06:00:00Z')).label, 'odpolední');
  assert.equal(iso(latestSlot(at('2026-10-25T13:59:59Z')).utc), '2026-10-25T06:00:00.000Z');
  assert.equal(latestSlot(at('2026-10-25T13:59:59Z')).label, 'ranní');
});

for (const [name, start, expectSlot] of [
  ['spring forward', '2026-03-29T04:59:00Z', '2026-03-29T05:00:00.000Z'],
  ['fall back', '2026-10-25T05:59:00Z', '2026-10-25T06:00:00.000Z'],
] as const) {
  test(`automatic run at 07:00 Prague on the DST day (${name}); empty delta → no edition, no editor call`, async (t) => {
    const env = testEngine(t, { start });
    env.s.scheduler.start();
    await env.s.builds.whenIdle();
    env.clock.advance(60_000);
    await env.s.builds.whenIdle();
    env.s.scheduler.stop();
    const s = slots(env);
    assert.equal(s.at(-1)!.outcome, 'started');
    assert.equal(iso(s.at(-1)!.slot_utc), expectSlot);
    assert.equal(s.at(-1)!.label, 'ranní');
    assert.equal(env.build(s.at(-1)!.build_id!).status, 'empty');
    assert.equal(env.editorCalls(), 0);
    assert.deepEqual(env.s.queries.list(), []);
    // The previous slot (yesterday 15:00) was far outside the catch-up window: recorded as missed, never run.
    assert.equal(s[0].outcome, 'missed');
  });
}

test('ad hoc does not shift the schedule; the scheduled edition is labelled ranní', async (t) => {
  const env = testEngine(t, { start: '2026-11-26T05:50:00Z' });            // 06:50 Prague
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T05:00:00Z') });
  env.or.push({ content: edition({ dalsi: [item('M1', ['#1'])] }) });
  const adhoc = await env.run('adhoc') as { buildId: number };
  assert.equal(env.build(adhoc.buildId).status, 'published');
  assert.equal(env.s.queries.view(adhoc.buildId).label, 'mimořádné');
  assert.equal(env.s.scheduler.nextSlot().utc, at('2026-11-26T06:00:00Z'));
  assert.equal(slots(env).length, 0);

  env.deliver(A, { id: 'm2', internalDate: at('2026-11-26T05:55:00Z') });
  env.or.push({ content: edition({ dalsi: [item('M2', ['#1'])] }) });
  env.clock.set('2026-11-26T06:00:10Z');
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  const s = slots(env);
  assert.equal(s.length, 1);
  assert.equal(s[0].slot_utc, at('2026-11-26T06:00:00Z'));
  assert.equal(s[0].outcome, 'started');
  const v = env.s.queries.view(s[0].build_id!);
  assert.equal(v.label, 'ranní');
  assert.equal(v.trigger, 'scheduled');
  assert.deepEqual(env.snapshot(s[0].build_id!), [`${A}/m2`]);
  // A second tick for the same slot does nothing.
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 2);
  assert.equal(env.s.scheduler.nextSlot().label, 'odpolední');
});

test('slot during a running ad hoc build → skipped_busy (one active build), not retried later', async (t) => {
  const env = testEngine(t, { start: '2026-11-26T05:59:00Z' });
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T05:00:00Z') });
  env.or.push({ content: edition({ dalsi: [item('M1', ['#1'])] }), delayMs: 120_000 });
  const adhoc = env.s.builds.trigger('adhoc') as { buildId: number };
  await flush();
  env.clock.set('2026-11-26T06:00:30Z');
  env.s.scheduler.tick();
  assert.deepEqual(slots(env).map((s) => [s.outcome, s.build_id]), [['skipped_busy', adhoc.buildId]]);
  env.clock.advance(120_000);
  await env.s.builds.whenIdle();
  assert.equal(env.build(adhoc.buildId).status, 'published');
  env.deliver(A, { id: 'm2', internalDate: at('2026-11-26T06:01:00Z') });
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 1);
  await env.s.sync.syncAll();
  assert.deepEqual(env.pending(), [`${A}/m2`]);                            // waits for the next slot or ad hoc
});

test('restart does not repeat a slot; catch-up window 180 min; unresolved bootstrap is recorded', async (t) => {
  const env = testEngine(t, { start: '2026-11-26T08:59:00Z' });            // 09:59 Prague, 179 min after 07:00
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  assert.deepEqual(slots(env).map((s) => s.outcome), ['started']);
  env.restart();
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 1);

  const late = testEngine(t, { start: '2026-11-26T09:01:00Z' });           // 181 min after the slot
  late.s.scheduler.tick();
  assert.deepEqual(slots(late).map((s) => s.outcome), ['missed']);
  assert.equal(late.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 0);

  const unresolved = testEngine(t, { start: '2026-11-26T06:00:05Z', resolved: false });
  unresolved.s.scheduler.tick();
  assert.deepEqual(slots(unresolved).map((s) => [s.outcome, s.build_id]), [['skipped_bootstrap', null]]);
  resolveBootstrap(unresolved.s.db, unresolved.clock.now());
  unresolved.s.scheduler.tick();                                            // the slot is decided; not retried
  assert.equal(unresolved.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 0);
});

test('scheduler ticks every 30 s and catches the 15:00 slot', async (t) => {
  const env = testEngine(t, { start: '2026-11-26T13:58:00Z' });            // 14:58 Prague
  env.s.scheduler.start();
  await env.s.builds.whenIdle();
  for (let i = 0; i < 5; i++) {
    env.clock.advance(30_000);
    await env.s.builds.whenIdle();
  }
  env.s.scheduler.stop();
  const s = slots(env).filter((x) => x.label === 'odpolední');
  assert.deepEqual(s.map((x) => [iso(x.slot_utc), x.outcome]), [['2026-11-26T14:00:00.000Z', 'started']]);
  assert.ok(s[0].slot_utc <= env.s.db.get<{ started_at: number }>('SELECT started_at FROM builds WHERE id = ?', s[0].build_id)!.started_at);
});

test('editions_expired is announced once when an edition leaves the 72 h window', () => {
  const clock = new FakeClock('2026-11-26T08:00:00Z');
  const rows = [{ id: 1, published_at: at('2026-11-23T08:00:30Z') }];
  const db = {
    all: (_sql: string, from: number, to: number) => rows.filter((r) => r.published_at > from && r.published_at <= to).map((r) => ({ id: r.id })),
    get: () => ({ x: 1 }), run: () => ({ changes: 0, lastInsertRowid: 0 }), tx: <T>(fn: () => T) => fn(), close() {},
  };
  const events = createEventBus();
  const seen: ServerEvent[] = [];
  events.on((e) => seen.push(e));
  const s = createScheduler({ db: db as never, clock, builds: { trigger: () => { throw new Error('no'); } }, catchupMin: 180, events, editionTtlH: 72 });
  s.tick();
  assert.deepEqual(seen, []);
  clock.advance(60_000);
  s.tick();
  assert.deepEqual(seen, [{ type: 'editions_expired', data: { ids: [1] } }]);
  clock.advance(30_000);
  s.tick();
  assert.equal(seen.length, 1);
});

// Automatic repeat of a failed build (decision 26. 11. 2026): same kind and slot label, 15 min after the failure.
test('retry: policy_denied slot build is repeated after 15 min with the same label; slot recorded once', async (t) => {
  const env = testEngine(t, { start: '2026-11-26T14:00:05Z' });            // 15:00 Prague
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T13:00:00Z') });
  env.or.facts.endpoints.data.endpoints[0].status = -2;                    // every approved endpoint refused
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  const first = env.s.db.get<{ id: number; fail_reason: string; finished_at: number }>('SELECT id, fail_reason, finished_at FROM builds')!;
  assert.equal(first.fail_reason, 'policy_denied');
  assert.equal(env.or.completeCalls, 0);
  const st = env.s.queries.status();
  assert.equal(st.lastFailure?.retryAt, first.finished_at + RETRY_AFTER_MS);

  env.or.facts.endpoints.data.endpoints[0].status = 0;                     // the provider recovers
  env.clock.advance(RETRY_AFTER_MS - 60_000);
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 1, 'not before 15 min');
  env.or.push({ content: edition({ dalsi: [item('M1', ['#1'])] }) });
  env.clock.advance(60_000);
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  const second = env.s.db.get<{ id: number; status: string; trigger: string; slot_utc: number }>(
    'SELECT id, status, trigger, slot_utc FROM builds WHERE id > ?', first.id)!;
  assert.deepEqual([second.status, second.trigger, second.slot_utc], ['published', 'scheduled', at('2026-11-26T14:00:00Z')]);
  assert.equal(env.s.queries.view(second.id).label, 'odpolední');
  assert.deepEqual(slots(env).map((s) => [s.outcome, s.build_id]), [['started', first.id]]);
  assert.equal(env.s.queries.status().lastFailure, null);
  env.clock.advance(RETRY_AFTER_MS);
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 2, 'nothing more after success');
});

test('retry: failures after a paid call are repeated at most 3 times; budget and invalid output never', async (t) => {
  const env = testEngine(t, { start: '2026-11-26T14:00:05Z' });
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T13:00:00Z') });
  env.or.push({ httpStatus: 500 }, { httpStatus: 500 }, { httpStatus: 500 }, { httpStatus: 500 });
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  for (let i = 0; i < 5; i++) {
    env.clock.advance(RETRY_AFTER_MS);
    env.s.scheduler.tick();
    await env.s.builds.whenIdle();
  }
  const b = env.s.db.all<{ fail_reason: string }>('SELECT fail_reason FROM builds ORDER BY id');
  assert.deepEqual(b.map((x) => x.fail_reason), ['editor_error', 'editor_error', 'editor_error', 'editor_error']);
  assert.equal(env.s.queries.status().lastFailure?.retryAt, null);

  const inv = testEngine(t, { start: '2026-11-26T14:00:05Z' });
  inv.deliver(A, { id: 'm1', internalDate: at('2026-11-26T13:00:00Z') });
  inv.or.push({ content: 'not json' });
  inv.s.scheduler.tick();
  await inv.s.builds.whenIdle();
  assert.equal(inv.s.db.get<{ fail_reason: string }>('SELECT fail_reason FROM builds')!.fail_reason, 'invalid_output');
  inv.clock.advance(RETRY_AFTER_MS);
  inv.s.scheduler.tick();
  await inv.s.builds.whenIdle();
  assert.equal(inv.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 1);
});

test('retry: not when the next slot is near, and an ad hoc failure is repeated as ad hoc', async (t) => {
  const env = testEngine(t, { start: '2026-11-26T05:50:00Z' });            // 06:50 Prague, slot 07:00 is near
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T05:00:00Z') });
  env.or.facts.endpoints.data.endpoints[0].status = -2;
  await env.run('adhoc');
  assert.equal(env.s.scheduler.nextRetry(), null);

  const ah = testEngine(t, { start: '2026-11-26T09:00:00Z' });
  ah.deliver(A, { id: 'm1', internalDate: at('2026-11-26T08:00:00Z') });
  ah.or.facts.endpoints.data.endpoints[0].status = -2;
  await ah.run('adhoc');
  ah.or.facts.endpoints.data.endpoints[0].status = 0;
  ah.or.push({ content: edition({ dalsi: [item('M1', ['#1'])] }) });
  ah.clock.advance(RETRY_AFTER_MS);
  ah.s.scheduler.tick();
  await ah.s.builds.whenIdle();
  const b = ah.s.db.all<{ trigger: string; status: string }>('SELECT trigger, status FROM builds ORDER BY id');
  assert.deepEqual(b.map((x) => [x.trigger, x.status]), [['adhoc', 'failed'], ['adhoc', 'published']]);
  assert.ok(slots(ah).every((s) => s.outcome === 'missed'), 'no slot started by the retry');
});

// Incident 27. 11. 2026: the computer woke up at 7:35, the scheduler caught up the 07:00 slot at once, DNS was not ready
// yet (ENOTFOUND on every account) and the slot ended as an empty edition while mail was waiting.
test('waking up without network: the slot build retries the sync within its sync budget and publishes the mail', async (t) => {
  const env = testEngine(t, { start: '2026-11-27T06:35:18Z' });            // 07:35 Prague, catch-up of the 07:00 slot
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-27T02:59:30Z') });
  env.gmail.offline = true;
  env.s.scheduler.tick();
  await flush();
  assert.equal(env.s.db.get<{ phase: string }>('SELECT phase FROM builds')!.phase, 'sync', 'still syncing, not frozen empty');
  env.gmail.offline = false;                                               // the network comes up
  env.or.push({ content: edition({ dalsi: [item('M1', ['#1'])] }) });
  env.clock.advance(SYNC_RETRY_MS);
  await env.s.builds.whenIdle();
  const b = env.s.db.get<{ status: string; snapshot_count: number; incomplete: number }>('SELECT status, snapshot_count, incomplete FROM builds')!;
  assert.deepEqual([b.status, b.snapshot_count, b.incomplete], ['published', 1, 0]);
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 1);
});

test('no network for the whole sync budget: the empty slot build is repeated after 15 min (free, same label)', async (t) => {
  const env = testEngine(t, { start: '2026-11-27T06:35:18Z' });
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-27T02:59:30Z') });
  env.gmail.offline = true;
  env.s.scheduler.tick();
  for (let i = 0; i < 12; i++) {                                           // 90 s sync budget in 10 s steps
    await flush();
    env.clock.advance(SYNC_RETRY_MS);
  }
  await env.s.builds.whenIdle();
  const first = env.s.db.get<{ id: number; status: string; finished_at: number }>('SELECT id, status, finished_at FROM builds')!;
  assert.equal(first.status, 'empty');
  assert.equal(nextRetry(env.s.db), null, 'nothing pending yet: no retry');

  env.gmail.offline = false;
  await env.s.sync.syncAll();                                              // the poller sees the mail once the network is back
  assert.equal(nextRetry(env.s.db)?.at, first.finished_at + RETRY_AFTER_MS);
  assert.equal(env.or.completeCalls, 0);
  env.or.push({ content: edition({ dalsi: [item('M1', ['#1'])] }) });
  env.clock.set(first.finished_at + RETRY_AFTER_MS);
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  const second = env.s.db.get<{ id: number; status: string; trigger: string; slot_utc: number }>(
    'SELECT id, status, trigger, slot_utc FROM builds WHERE id > ?', first.id)!;
  assert.deepEqual([second.status, second.trigger, second.slot_utc], ['published', 'scheduled', at('2026-11-27T06:00:00Z')]);
  assert.equal(env.s.queries.view(second.id).label, 'ranní');
  assert.deepEqual(slots(env).map((s) => [s.outcome, s.build_id]), [['started', first.id]]);
});

test('an empty build after a successful sync is not repeated', async (t) => {
  const env = testEngine(t, { start: '2026-11-27T06:00:05Z' });
  env.s.scheduler.tick();
  await env.s.builds.whenIdle();
  assert.equal(env.s.db.get<{ status: string }>('SELECT status FROM builds')!.status, 'empty');
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-27T06:10:00Z') });
  await env.s.sync.syncAll();
  assert.equal(nextRetry(env.s.db), null);
});
