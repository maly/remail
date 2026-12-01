import test from 'node:test';
import assert from 'node:assert/strict';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// V0.2 "Příchozí pošta" (zadání §5.4): a message handled before the snapshot is left out of the build (build_skipped),
// the editor never sees it, and the publication marks it processed by that build – only if it is still handled then.

type T = Parameters<typeof testEngine>[0];

async function twoPending(t: T) {
  const env = testEngine(t);
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Schůzka ve čtvrtek', body: 'Potvrďte účast.' });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Objednávka odeslána', body: 'Balík je na cestě.' });
  await env.s.sync.syncAll();
  return env;
}

const seqOf = (env: Env, account: string, id: string) =>
  env.s.db.get<{ seq: number }>('SELECT seq FROM messages WHERE account = ? AND gmail_id = ?', account, id)!.seq;
const snapshot = (env: Env, buildId: number) =>
  env.s.db.all<{ s: number }>('SELECT message_seq AS s FROM build_messages WHERE build_id = ? ORDER BY ref_n', buildId).map((r) => r.s);
const skipped = (env: Env, buildId: number) =>
  env.s.db.all<{ s: number }>('SELECT message_seq AS s FROM build_skipped WHERE build_id = ?', buildId).map((r) => r.s);
const msg = (env: Env, account: string, id: string) =>
  ({ ...env.s.db.get<{ state: string; processed_build: number | null }>('SELECT state, processed_build FROM messages WHERE account = ? AND gmail_id = ?', account, id)! });

test('a handled message is skipped by the snapshot, the editor does not see it, the publication marks it processed', async (t) => {
  const env = await twoPending(t);
  await env.s.done.markMessage(B, 'b1');
  env.or.push({ content: edition({ potrebuje: [item('Schůzka', ['#1'])] }) });
  const id = (await env.run() as { buildId: number }).buildId;
  assert.deepEqual(snapshot(env, id), [seqOf(env, A, 'a1')]);
  assert.deepEqual(skipped(env, id), [seqOf(env, B, 'b1')]);
  assert.deepEqual(msg(env, B, 'b1'), { state: 'processed', processed_build: id });
  assert.deepEqual(msg(env, A, 'a1'), { state: 'processed', processed_build: id });
  const editorInput = JSON.stringify(env.or.bodies.at(-1));
  assert.ok(editorInput.includes('Schůzka ve čtvrtek'));
  assert.ok(!editorInput.includes('Objednávka odeslána'), 'the editor never gets a handled message');
});

test('a handling undone before the snapshot: the message is in the edition', async (t) => {
  const env = await twoPending(t);
  await env.s.done.markMessage(B, 'b1');
  await env.s.done.undoMessage(B, 'b1');
  env.or.push({ content: edition({ potrebuje: [item('Schůzka a objednávka', ['#1', '#2'])] }) });
  const id = (await env.run() as { buildId: number }).buildId;
  assert.deepEqual(snapshot(env, id), [seqOf(env, A, 'a1'), seqOf(env, B, 'b1')]);
  assert.deepEqual(skipped(env, id), []);
});

test('a handling undone between the snapshot and the publication: the message stays pending and goes into the next build', async (t) => {
  const env = await twoPending(t);
  await env.s.done.markMessage(B, 'b1');
  env.setHooks({ afterPhase: async (_id, phase) => { if (phase === 'freeze') await env.s.done.undoMessage(B, 'b1'); } });
  env.or.push({ content: edition({ potrebuje: [item('Schůzka', ['#1'])] }) });
  const first = (await env.run() as { buildId: number }).buildId;
  assert.deepEqual(skipped(env, first), [seqOf(env, B, 'b1')]);
  assert.deepEqual(msg(env, B, 'b1'), { state: 'pending', processed_build: null });
  env.setHooks({});
  env.or.push({ content: edition({ potrebuje: [item('Objednávka', ['#1'])] }) });
  const second = (await env.run() as { buildId: number }).buildId;
  assert.deepEqual(snapshot(env, second), [seqOf(env, B, 'b1')]);
  assert.deepEqual(msg(env, B, 'b1'), { state: 'processed', processed_build: second });
});

test('an undo that did not finish (undo_partial) is not handled: the message goes into the snapshot', async (t) => {
  const env = await twoPending(t);
  await env.s.done.markMessage(B, 'b1');
  env.gmail.fail(B, 'unarchive', 'http500', { id: 'b1' });
  assert.equal((await env.s.done.undoMessage(B, 'b1')).status, 'undo_partial');
  env.or.push({ content: edition({ potrebuje: [item('Schůzka a objednávka', ['#1', '#2'])] }) });
  const id = (await env.run() as { buildId: number }).buildId;
  assert.deepEqual(snapshot(env, id), [seqOf(env, A, 'a1'), seqOf(env, B, 'b1')]);
});

test('only handled messages pending: the build is empty and they stay pending', async (t) => {
  const env = await twoPending(t);
  await env.s.done.markMessage(A, 'a1');
  await env.s.done.markMessage(B, 'b1');
  const calls = env.or.bodies.length;
  const id = (await env.run() as { buildId: number }).buildId;
  assert.equal(env.s.db.get<{ status: string }>('SELECT status FROM builds WHERE id = ?', id)!.status, 'empty');
  assert.equal(env.or.bodies.length, calls, 'no editor call');
  assert.deepEqual(env.pending(), [`${A}/a1`, `${B}/b1`]);
});
