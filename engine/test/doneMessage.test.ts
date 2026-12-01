import test from 'node:test';
import assert from 'node:assert/strict';
import { isEngineError } from '../src/errors.ts';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// V0.2 "Příchozí pošta" (zadání .devdoc/ReMail_V0.2_Prichozi_posta_zadani.md §5.3): one message can be marked handled
// on its own (the login panel, the incoming list). Same queue, same exact restore and the same covering rule as items:
// a message held by a handled item and by a handled message comes back to the Inbox only with the last undo.

type T = Parameters<typeof testEngine>[0];
const inbox = (env: Env, account: string, id: string) => env.gmail.labelsOf(account, id).includes('INBOX');
const writes = (env: Env) => env.gmail.calls.filter((c) => c.method !== 'GET').map((c) => `${c.op}:${c.account}/${c.id}`);

async function pendingOnly(t: T) {
  const env = testEngine(t);
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Váš ověřovací kód', body: 'Kód 482913.' });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Objednávka', body: 'Děkujeme.' });
  await env.s.sync.syncAll();
  return env;
}

async function published(t: T) {
  const env = await pendingOnly(t);
  env.or.push({ content: edition({ potrebuje: [item('Kód a objednávka', ['#1', '#2'])] }) });
  const r = await env.run() as { buildId: number };
  return { env, id: r.buildId };
}

test('markMessage archives one pending message, is idempotent, touches no other message and calls no model', async (t) => {
  const env = await pendingOnly(t);
  const calls = env.or.bodies.length;
  const s = await env.s.done.markMessage(A, 'a1');
  assert.deepEqual({ status: s.status, archive: s.archive, account: s.account, gmailId: s.gmailId },
    { status: 'done', archive: 'removed', account: A, gmailId: 'a1' });
  assert.ok(!inbox(env, A, 'a1'));
  assert.ok(inbox(env, B, 'b1'));
  assert.equal((await env.s.done.markMessage(A, 'a1')).status, 'done');
  assert.deepEqual(writes(env), [`archive:${A}/a1`]);
  assert.equal(env.or.bodies.length, calls);
  assert.deepEqual(env.s.done.listMessages(0).map((x) => `${x.gmailId}:${x.status}`), ['a1:done']);
  assert.equal(env.s.db.get<{ n: number }>("SELECT count(*) AS n FROM done_ops WHERE kind = 'item'")!.n, 0);
});

test('an unknown message is 404; a processed message (after an edition) can be handled', async (t) => {
  const { env } = await published(t);
  await assert.rejects(env.s.done.markMessage(A, 'nope'), (e) => isEngineError(e) && e.code === 'not_found');
  await assert.rejects(env.s.done.undoMessage(A, 'nope'), (e) => isEngineError(e) && e.code === 'not_found');
  assert.equal((await env.s.done.markMessage(B, 'b1')).status, 'done');
  assert.ok(!inbox(env, B, 'b1'));
});

test('undoMessage restores INBOX only where removed; an already archived message stays archived', async (t) => {
  const env = await pendingOnly(t);
  env.gmail.removeLabels(B, 'b1', ['INBOX']);
  assert.equal((await env.s.done.markMessage(B, 'b1')).archive, 'already');
  assert.equal((await env.s.done.undoMessage(B, 'b1')).restore, 'not_needed');
  assert.ok(!inbox(env, B, 'b1'));
  await env.s.done.markMessage(A, 'a1');
  const u = await env.s.done.undoMessage(A, 'a1');
  assert.deepEqual({ status: u.status, restore: u.restore }, { status: 'undone', restore: 'restored' });
  assert.ok(inbox(env, A, 'a1'));
  assert.deepEqual(env.s.done.listMessages(0), [], 'undone operations are not listed');
  assert.equal((await env.s.done.markMessage(A, 'a1')).status, 'done', 'a new mark after a full undo');
});

test('partial, finishing, insufficient_scope; undo_partial can be retried and re-marked', async (t) => {
  const env = await pendingOnly(t);
  env.gmail.readOnly.add(A);
  const p = await env.s.done.markMessage(A, 'a1');
  assert.deepEqual({ status: p.status, errorCode: p.errorCode }, { status: 'partial', errorCode: 'insufficient_scope' });
  env.gmail.readOnly.delete(A);
  assert.equal((await env.s.done.markMessage(A, 'a1')).status, 'done');
  env.gmail.fail(A, 'unarchive', 'http500', { id: 'a1' });
  assert.equal((await env.s.done.undoMessage(A, 'a1')).status, 'undo_partial');
  assert.ok(!inbox(env, A, 'a1'));
  assert.equal((await env.s.done.markMessage(A, 'a1')).status, 'done', 're-marking uses the active operation');
  assert.equal((await env.s.done.undoMessage(A, 'a1')).status, 'undone');
  assert.ok(inbox(env, A, 'a1'));
});

test('a message handled on its own and as a source of an item: INBOX comes back only with the last undo (both orders)', async (t) => {
  for (const order of [['message', 'item'], ['item', 'message']] as const) {
    const { env, id } = await published(t);
    await env.s.done.markMessage(A, 'a1');
    await env.s.done.mark(id, 'potrebuje.0');
    const undo = (w: 'message' | 'item') => (w === 'message' ? env.s.done.undoMessage(A, 'a1') : env.s.done.undo(id, 'potrebuje.0'));
    await undo(order[0]);
    assert.ok(!inbox(env, A, 'a1'), `${order[0]} undone first: the other still holds a1`);
    await undo(order[1]);
    assert.ok(inbox(env, A, 'a1'), `${order[1]} undone last: a1 back`);
    assert.ok(inbox(env, B, 'b1'));
  }
});

test('recover covers message operations: an interrupted archive is shown as partial', async (t) => {
  const env = await pendingOnly(t);
  const now = env.clock.now();
  const op = env.s.db.run("INSERT INTO done_ops (kind, account, gmail_id, status, created_at, updated_at) VALUES ('message', ?, 'a1', 'archiving', ?, ?)",
    A, now, now).lastInsertRowid;
  env.s.db.run(`INSERT INTO done_op_messages (op_id, ref, account, gmail_id, had_inbox, archive, updated_at) VALUES (?, 'msg', ?, 'a1', 1, 'pending', ?)`,
    op, A, now);
  env.gmail.removeLabels(A, 'a1', ['INBOX']);
  env.restart();
  const s = env.s.done.listMessages(0)[0];
  assert.deepEqual({ status: s.status, errorCode: s.errorCode }, { status: 'partial', errorCode: 'interrupted' });
  assert.equal((await env.s.done.markMessage(A, 'a1')).archive, 'removed');
  await env.s.done.undoMessage(A, 'a1');
  assert.ok(inbox(env, A, 'a1'));
});

test('listMessages: window by creation time, newest first', async (t) => {
  const env = await pendingOnly(t);
  await env.s.done.markMessage(A, 'a1');
  env.clock.advance(60_000);
  const since = env.clock.now();
  await env.s.done.markMessage(B, 'b1');
  assert.deepEqual(env.s.done.listMessages(0).map((x) => x.gmailId), ['b1', 'a1']);
  assert.deepEqual(env.s.done.listMessages(since).map((x) => x.gmailId), ['b1']);
});
