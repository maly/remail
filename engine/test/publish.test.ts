import test from 'node:test';
import assert from 'node:assert/strict';
import { A, B, at, Crash, edition, item, testEngine, type Env } from './harness.ts';

// Restart during publication (§14): a crash before the transaction, inside it (after UPDATE messages, before COMMIT)
// or right after COMMIT never loses a message and never consumes one twice. A process with another boot id or past
// the deadline does not pass the first step of the transaction.

function two(env: Env) {
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z') });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z') });
  env.or.push({ content: edition({ dalsi: [item('Obě zprávy', ['#1', '#2'])] }) });
}

for (const hook of ['beforeTx', 'inTx'] as const) {
  test(`crash ${hook} → after restart the build is interrupted and every message is still pending`, async (t) => {
    const env = testEngine(t);
    two(env);
    env.setHooks({ [hook]: () => { env.s.crash(); throw new Crash(); } });
    const r = env.s.builds.trigger('adhoc') as { buildId: number };
    await env.s.builds.whenIdle();
    env.setHooks({});
    env.restart();
    const b = env.build(r.buildId);
    assert.equal(b.status, 'failed');
    assert.equal(b.fail_reason, 'interrupted');
    assert.deepEqual(env.pending(), [`${A}/a1`, `${B}/b1`]);
    assert.equal(env.s.db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE state = 'processed'")!.n, 0);
    assert.equal(env.s.builds.activeBuildId(), null);                   // lock released by recovery
    // The next build publishes the same delta exactly once.
    env.or.push({ content: edition({ dalsi: [item('Obě zprávy', ['#1', '#2'])] }) });
    const r2 = await env.run() as { buildId: number };
    assert.equal(env.build(r2.buildId).status, 'published');
    assert.deepEqual(env.snapshot(r2.buildId), [`${A}/a1`, `${B}/b1`]);
    assert.deepEqual(env.pending(), []);
  });
}

test('crash right after COMMIT → the edition stays published, nothing is consumed twice', async (t) => {
  const env = testEngine(t);
  two(env);
  env.setHooks({ afterCommit: () => { env.s.crash(); throw new Crash(); } });
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await env.s.builds.whenIdle();
  env.setHooks({});
  env.restart();
  assert.equal(env.build(r.buildId).status, 'published');
  assert.deepEqual(Object.values(env.states()), ['processed', 'processed']);
  assert.equal(env.s.queries.view(r.buildId).messageCount, 2);
  const r2 = await env.run() as { buildId: number };
  assert.equal(env.build(r2.buildId).status, 'empty');
  assert.equal(env.editorCalls(), 1);
});

test('a build owned by another boot id is never published by this process', async (t) => {
  const env = testEngine(t);
  two(env);
  env.setHooks({ afterPhase: (id, phase) => {
    if (phase === 'publish') env.s.db.run("UPDATE builds SET boot_id = 'someone-else' WHERE id = ?", id);
  } });
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await env.s.builds.whenIdle();
  assert.equal(env.build(r.buildId).status, 'building');               // not ours to finish; recovery will
  assert.equal(env.pending().length, 2);
  assert.equal(env.s.db.get<{ status: string }>('SELECT status FROM model_calls WHERE build_id = ?', r.buildId)!.status, 'late');
  env.setHooks({});
  env.restart();
  assert.equal(env.build(r.buildId).fail_reason, 'interrupted');
  assert.equal(env.pending().length, 2);
});

test('deadline passed before the transaction → refused, build timeout, delta kept', async (t) => {
  const env = testEngine(t);
  two(env);
  env.setHooks({ afterPhase: (id, phase) => {
    if (phase === 'publish') env.s.db.run('UPDATE builds SET deadline_at = ? WHERE id = ?', env.clock.now(), id);
  } });
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await env.s.builds.whenIdle();
  assert.equal(env.build(r.buildId).fail_reason, 'timeout');
  assert.equal(env.pending().length, 2);
  assert.deepEqual(env.s.queries.list(), []);
});

test('integrity: a snapshot message consumed meanwhile → integrity_error, nothing consumed', async (t) => {
  const env = testEngine(t);
  two(env);
  env.setHooks({ afterPhase: (_id, phase) => {
    if (phase === 'publish') env.s.db.run(`UPDATE messages SET state = 'historical' WHERE gmail_id = 'b1'`);
  } });
  const r = env.s.builds.trigger('adhoc') as { buildId: number };
  await env.s.builds.whenIdle();
  assert.equal(env.build(r.buildId).fail_reason, 'integrity_error');
  assert.deepEqual(env.pending(), [`${A}/a1`]);
});
