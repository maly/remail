import test from 'node:test';
import assert from 'node:assert/strict';
import { numberPublishedItems } from '../src/edition/items.ts';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// Item numbers ("Položka #123"): one global, never reused sequence, assigned in the publication transaction in the order
// the edition shows its items; editions published before schema v5 are numbered at start in build order. view.json stays
// untouched (the number is attached when an edition or a saved item is read).

const numbers = (env: Env, id: number) =>
  env.s.queries.view(id).sections.flatMap((s) => s.items.map((it) => `${it.id}=${it.no}`));

async function publish(env: Env, id: string, hour: string, parts: Parameters<typeof edition>[0]) {
  env.deliver(A, { id, internalDate: at(`2026-11-26T${hour}:00:00Z`), subject: `Předmět ${id}`, body: `Tělo ${id}.` });
  env.or.push({ content: edition(parts) });
  const r = await env.run() as { buildId: number };
  assert.equal(env.build(r.buildId).status, 'published');
  return r.buildId;
}

test('items get a global number in display order at publication; the next edition continues the sequence', async (t) => {
  const env = testEngine(t);
  const first = await publish(env, 'a1', '05', {
    dalsi: [item('Třetí', ['#1']), item('Čtvrtá', ['#1'])],
    stalo_se: [item('První', ['#1'])],
    potrebuje: [item('Druhá', ['#1'])],
  });
  assert.deepEqual(numbers(env, first), ['stalo_se.0=1', 'potrebuje.0=2', 'dalsi.0=3', 'dalsi.1=4']);

  env.clock.advance(3_600_000);
  const second = await publish(env, 'a2', '06', { zajimave: [item('Pátá', ['#1'])] });
  assert.deepEqual(numbers(env, second), ['zajimave.0=5']);
  assert.deepEqual(numbers(env, first), ['stalo_se.0=1', 'potrebuje.0=2', 'dalsi.0=3', 'dalsi.1=4'], 'older numbers never change');

  // Persistent across a restart, and the saved item ("K návratu") carries the same number.
  env.restart();
  assert.deepEqual(numbers(env, second), ['zajimave.0=5']);
  assert.equal(env.s.saved.save(first, 'dalsi.1').item.no, 4);
  assert.equal(env.s.saved.list()[0].item.no, 4);

  // view.json is not rewritten: replay of the published edition is still identical.
  assert.equal(env.s.diag.replay(first).identical, true);
});

test('a failed build gets no numbers and burns none', async (t) => {
  const env = testEngine(t);
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'X', body: 'Y.' });
  env.or.push({ content: '{"not":"an edition"}' });
  const failed = await env.run() as { buildId: number };
  assert.equal(env.build(failed.buildId).status, 'failed');
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM item_numbers')!.n, 0);

  env.clock.advance(3_600_000);
  const ok = await publish(env, 'a1', '06', { dalsi: [item('Jediná', ['#1'])] });
  assert.deepEqual(numbers(env, ok), ['dalsi.0=1']);
});

test('editions published before schema v5 are numbered at start in build order; repeated start changes nothing', async (t) => {
  const env = testEngine(t);
  const first = await publish(env, 'a1', '05', { dalsi: [item('A', ['#1']), item('B', ['#1'])] });
  env.clock.advance(3_600_000);
  const second = await publish(env, 'a2', '06', { stalo_se: [item('C', ['#1'])] });
  // Simulate a database from before v5: the publications exist, their numbers do not.
  env.s.db.run('DELETE FROM item_numbers');
  assert.equal(env.s.queries.view(first).sections.flatMap((s) => s.items)[0].no, undefined, 'unnumbered item has no number');

  assert.equal(numberPublishedItems(env.s.db, env.s.artifacts), 3);
  assert.deepEqual(numbers(env, first), ['dalsi.0=4', 'dalsi.1=5'], 'sequence continues, a number is never reused');
  assert.deepEqual(numbers(env, second), ['stalo_se.0=6']);
  assert.equal(numberPublishedItems(env.s.db, env.s.artifacts), 0);
  assert.deepEqual(numbers(env, first), ['dalsi.0=4', 'dalsi.1=5']);
});
