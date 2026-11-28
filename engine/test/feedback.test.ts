import test from 'node:test';
import assert from 'node:assert/strict';
import { isEngineError } from '../src/errors.ts';
import type { FeedbackInput } from '../src/types.ts';
import { A, B, at, edition, item, testEngine } from './harness.ts';

// Feedback (§14 Zpětná vazba): four types, optional comment, bound to the edition and to a source (missing) or an
// item (others) plus the exact input/output/config/view versions. Nothing else changes.

async function published(t: Parameters<typeof testEngine>[0]) {
  const env = testEngine(t);
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z') });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z') });
  env.or.push({ content: edition({ stalo_se: [item('První', ['#1'])], dalsi: [item('Druhá', ['#1', '#2'])] }) });
  const r = await env.run() as { buildId: number };
  return { env, id: r.buildId };
}

const snapshotTables = (env: ReturnType<typeof testEngine>) => JSON.stringify(['messages', 'builds', 'build_messages', 'model_calls',
  'budget_ledger'].map((tbl) => env.s.db.all(`SELECT * FROM ${tbl} ORDER BY rowid`)));

test('all four types are stored with the binding and the exact versions; nothing else changes', async (t) => {
  const { env, id } = await published(t);
  const before = snapshotTables(env);
  const inputs: FeedbackInput[] = [
    { editionId: id, type: 'missing', sourceRef: '#2', comment: 'Chybí zmínka o termínu.' },
    { editionId: id, type: 'underrated', itemId: 'dalsi.0' },
    { editionId: id, type: 'overrated', itemId: 'stalo_se.0', comment: '  ' },
    { editionId: id, type: 'factual_error', itemId: 'dalsi.0', sourceRef: '#2', comment: 'Špatné datum.' },
  ];
  const ids = inputs.map((i) => env.s.feedback.add(i).id);
  assert.equal(new Set(ids).size, 4);
  assert.equal(snapshotTables(env), before);

  const b = env.build(id);
  const rows = env.s.db.all<Record<string, unknown>>('SELECT * FROM feedback ORDER BY id');
  for (const r of rows) {
    assert.equal(r.build_id, id);
    for (const k of ['config_sha256', 'input_sha256', 'output_sha256', 'view_sha256']) assert.equal(r[k], b[k], k);
  }
  assert.deepEqual(env.s.feedback.list(id), [
    { editionId: id, type: 'missing', sourceRef: '#2', comment: 'Chybí zmínka o termínu.' },
    { editionId: id, type: 'underrated', itemId: 'dalsi.0' },
    { editionId: id, type: 'overrated', itemId: 'stalo_se.0' },
    { editionId: id, type: 'factual_error', itemId: 'dalsi.0', sourceRef: '#2', comment: 'Špatné datum.' },
  ]);
});

test('invalid bindings are rejected with 400 and store nothing', async (t) => {
  const { env, id } = await published(t);
  const bad: FeedbackInput[] = [
    { editionId: id, type: 'missing', itemId: 'dalsi.0', sourceRef: '#1' },
    { editionId: id, type: 'missing' },
    { editionId: id, type: 'missing', sourceRef: '#9' },
    { editionId: id, type: 'missing', sourceRef: '#1.1' },
    { editionId: id, type: 'underrated' },
    { editionId: id, type: 'overrated', itemId: 'dalsi.7' },
    { editionId: id, type: 'factual_error', itemId: 'stalo_se.0', sourceRef: '#2' },
    { editionId: id, type: 'praise' as never, itemId: 'dalsi.0' },
    { editionId: 999, type: 'underrated', itemId: 'dalsi.0' },
    { editionId: id, type: 'underrated', itemId: 'dalsi.0', comment: 'x'.repeat(4001) },
  ];
  for (const i of bad) assert.throws(() => env.s.feedback.add(i), (e) => isEngineError(e, 'bad_request') && e.http === 400, JSON.stringify(i));
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM feedback')!.n, 0);
  env.clock.advance(72 * 3_600_000);
  assert.throws(() => env.s.feedback.add({ editionId: id, type: 'underrated', itemId: 'dalsi.0' }), (e) => isEngineError(e, 'bad_request'));
});
