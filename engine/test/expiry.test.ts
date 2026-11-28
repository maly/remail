import test from 'node:test';
import assert from 'node:assert/strict';
import { isEngineError } from '../src/errors.ts';
import { A, at, edition, item, testEngine } from './harness.ts';

// Visibility (§14 Zobrazení a expirace): an edition is available 72 h after publication (configurable), then it
// disappears from the UI (410) without any effect on the delta or on the technical history.

const H = 3_600_000;

test('visible for 71:59, expired (410) at 72 h; the delta and the stored build are untouched', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'm', internalDate: at('2026-11-26T07:00:00Z') });
  env.or.push({ content: edition({ dalsi: [item('M', ['#1'])] }) });
  const r = await env.run() as { buildId: number };
  const states = env.states();

  env.clock.advance(72 * H - 60_000);
  assert.equal(env.s.queries.view(r.buildId).buildId, r.buildId);
  assert.equal(env.s.queries.sources(r.buildId).length, 1);
  assert.deepEqual(env.s.queries.list().map((e) => e.id), [r.buildId]);

  env.clock.advance(60_000);
  for (const fn of [() => env.s.queries.view(r.buildId), () => env.s.queries.sources(r.buildId), () => env.s.queries.source(r.buildId, '#1')]) {
    assert.throws(fn, (e) => isEngineError(e, 'expired') && e.http === 410);
  }
  assert.deepEqual(env.s.queries.list(), []);
  assert.deepEqual(env.states(), states);
  assert.equal(env.build(r.buildId).status, 'published');            // technical history keeps it
  assert.equal(env.s.diag.replay(r.buildId).identical, true);
  // Unknown or unpublished ids are 404, not 410.
  assert.throws(() => env.s.queries.view(999), (e) => isEngineError(e, 'not_found') && e.http === 404);
});

test('the window is configurable (EDITION_TTL_H) and the list is newest first', async (t) => {
  const env = testEngine(t, { config: { editionTtlH: 2 } });
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T07:00:00Z') });
  env.or.push({ content: edition({ dalsi: [item('M1', ['#1'])] }) });
  const r1 = await env.run() as { buildId: number };
  env.clock.advance(H);
  env.deliver(A, { id: 'm2', internalDate: at('2026-11-26T08:30:00Z') });
  env.or.push({ content: edition({ dalsi: [item('M2', ['#1'])] }) });
  const r2 = await env.run() as { buildId: number };
  assert.deepEqual(env.s.queries.list().map((e) => e.id), [r2.buildId, r1.buildId]);
  env.clock.advance(H);
  assert.deepEqual(env.s.queries.list().map((e) => e.id), [r2.buildId]);
  assert.throws(() => env.s.queries.view(r1.buildId), (e) => isEngineError(e, 'expired'));
});
