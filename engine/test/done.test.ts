import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEngineError } from '../src/errors.ts';
import { call, freePort } from './fakes/http.ts';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// V0.2 "Vyřízeno": marking an item handled removes INBOX from all its source messages (across accounts), nothing else;
// the state belongs to the item and survives restarts; undo brings INBOX back only where this operation removed it and
// no other handled item still covers the message; partial failures are shown as they are and can be finished or reverted.

const H = 3_600_000;
type T = Parameters<typeof testEngine>[0];

async function published(t: T) {
  const env = testEngine(t);
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Schůzka', body: 'Potvrďte účast.' });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Faktura', body: 'Faktura za listopad.' });
  env.deliver(A, { id: 'a2', internalDate: at('2026-11-26T07:00:00Z'), subject: 'Zpravodaj', body: 'Novinky.' });
  env.or.push({ content: edition({
    potrebuje: [item('Schůzka a faktura', ['#1', '#2'])],      // two sources, two accounts
    dalsi: [item('Schůzka znovu', ['#1']), item('Zpravodaj', ['#3'])],   // dalsi.0 shares a1 with potrebuje.0
  }) });
  const r = await env.run() as { buildId: number };
  return { env, id: r.buildId };
}

const inbox = (env: Env, account: string, id: string) => env.gmail.labelsOf(account, id).includes('INBOX');
const writes = (env: Env) => env.gmail.calls.filter((c) => c.method !== 'GET').map((c) => `${c.op}:${c.account}/${c.id}`);
const listed = (env: Env, id: number) => env.s.done.list(id).map((x) => `${x.itemId}:${x.status}`);
const untouched = (env: Env) => JSON.stringify(['messages', 'builds', 'build_messages', 'model_calls', 'budget_ledger', 'feedback',
  'jev_results', 'saved_items', 'item_numbers', 'research', 'research_turns', 'explanations'].map((tbl) => env.s.db.all(`SELECT * FROM ${tbl} ORDER BY rowid`)));

test('one item with sources in two accounts: INBOX removed from both, other labels kept, nothing else changes', async (t) => {
  const { env, id } = await published(t);
  env.gmail.addLabels(A, 'a1', ['STARRED']);
  const before = untouched(env);
  const calls = env.or.bodies.length;

  const dto = await env.s.done.mark(id, 'potrebuje.0');
  assert.equal(dto.status, 'done');
  assert.deepEqual(dto.sources.map((s) => `${s.ref}:${s.account}/${s.gmailId}:${s.archive}`),
    [`#1:${A}/a1:removed`, `#2:${B}/b1:removed`]);
  assert.deepEqual(env.gmail.labelsOf(A, 'a1').sort(), ['STARRED', 'UNREAD']);   // read state and other labels stay
  assert.deepEqual(env.gmail.labelsOf(B, 'b1'), ['UNREAD']);
  assert.ok(inbox(env, A, 'a2'), 'other messages stay in the Inbox');
  assert.deepEqual(writes(env), [`archive:${A}/a1`, `archive:${B}/b1`]);
  assert.deepEqual(listed(env, id), ['potrebuje.0:done']);
  // Idempotent: a second mark changes nothing in Gmail.
  assert.equal((await env.s.done.mark(id, 'potrebuje.0')).status, 'done');
  assert.equal(writes(env).length, 2);
  // Sync after archiving keeps membership and processing state (archived mail is still inbound mail).
  const states = env.states();
  await env.s.sync.syncAll();
  assert.deepEqual(env.states(), states);
  assert.equal(untouched(env), before);
  assert.equal(env.or.bodies.length, calls, 'no model call');
  const ev = env.s.seen.filter((e) => e.type === 'done_changed').map((e) => (e.data as { status: string }).status);
  assert.deepEqual(ev, ['archiving', 'done']);
});

test('a shared source: the other item stays visible; undo keeps the message archived while another item covers it', async (t) => {
  const { env, id } = await published(t);
  await env.s.done.mark(id, 'dalsi.0');                      // a1 only
  assert.deepEqual(listed(env, id), ['dalsi.0:done']);       // potrebuje.0 (also cites a1) stays in the edition
  assert.ok(!inbox(env, A, 'a1'));

  const both = await env.s.done.mark(id, 'potrebuje.0');
  assert.deepEqual(both.sources.map((s) => s.archive), ['already', 'removed']);   // a1 already out, b1 removed now

  // Undo of the item that removed a1: potrebuje.0 still wants it archived → INBOX stays off, potrebuje.0 takes it over.
  const u1 = await env.s.done.undo(id, 'dalsi.0');
  assert.equal(u1.status, 'undone');
  assert.equal(u1.sources[0].restore, 'kept');
  assert.ok(!inbox(env, A, 'a1'));
  assert.deepEqual(listed(env, id), ['potrebuje.0:done']);

  // The last undo brings both messages back.
  const u2 = await env.s.done.undo(id, 'potrebuje.0');
  assert.deepEqual(u2.sources.map((s) => s.restore), ['restored', 'restored']);
  assert.ok(inbox(env, A, 'a1') && inbox(env, B, 'b1'));
  assert.deepEqual(listed(env, id), []);
});

test('undo of the covering item first: the item that found the message already archived does not restore it', async (t) => {
  const { env, id } = await published(t);
  await env.s.done.mark(id, 'dalsi.0');
  await env.s.done.mark(id, 'potrebuje.0');
  const u = await env.s.done.undo(id, 'potrebuje.0');
  assert.deepEqual(u.sources.map((s) => s.restore), ['not_needed', 'restored']);
  assert.ok(!inbox(env, A, 'a1'), 'dalsi.0 is still handled');
  assert.ok(inbox(env, B, 'b1'));
  await env.s.done.undo(id, 'dalsi.0');
  assert.ok(inbox(env, A, 'a1'));
});

test('messages archived before stay archived on undo; a deleted message counts as archived; no other message moves', async (t) => {
  const { env, id } = await published(t);
  env.gmail.removeLabels(B, 'b1', ['INBOX']);                // the reader archived it in Gmail
  env.gmail.remove(A, 'a1');                                 // and deleted the other one
  const dto = await env.s.done.mark(id, 'potrebuje.0');
  assert.equal(dto.status, 'done');
  assert.deepEqual(dto.sources.map((s) => s.archive), ['gone', 'already']);
  assert.deepEqual(writes(env), []);

  const u = await env.s.done.undo(id, 'potrebuje.0');
  assert.equal(u.status, 'undone');
  assert.deepEqual(u.sources.map((s) => s.restore), ['not_needed', 'not_needed']);
  assert.deepEqual(writes(env), [], 'nothing is moved into the Inbox');
  assert.ok(!inbox(env, B, 'b1'));
  assert.ok(inbox(env, A, 'a2'));
});

test('partial failure: the item is not handled; finishing retries only the failed source; undo reverts only own changes', async (t) => {
  const { env, id } = await published(t);
  env.gmail.fail(B, 'archive', 'http500', { id: 'b1' });
  const p = await env.s.done.mark(id, 'potrebuje.0');
  assert.equal(p.status, 'partial');
  assert.deepEqual(p.sources.map((s) => `${s.archive}:${s.errorCode}`), ['removed:null', 'failed:gmail_error']);
  assert.match(p.sources[1].error!, /HTTP 500/);
  assert.deepEqual(listed(env, id), ['potrebuje.0:partial']);

  // Finish: only b1 is tried again.
  const f = await env.s.done.mark(id, 'potrebuje.0');
  assert.equal(f.status, 'done');
  assert.deepEqual(writes(env), [`archive:${A}/a1`, `archive:${B}/b1`, `archive:${B}/b1`]);

  // Revert a partial operation instead: only a1 (removed by it) comes back.
  const { env: env2, id: id2 } = await published(t);
  env2.gmail.fail(B, 'getMetadata', 'http500', { id: 'b1' });
  assert.equal((await env2.s.done.mark(id2, 'potrebuje.0')).status, 'partial');
  const u = await env2.s.done.undo(id2, 'potrebuje.0');
  assert.equal(u.status, 'undone');
  assert.deepEqual(u.sources.map((s) => s.restore), ['restored', 'not_needed']);
  assert.deepEqual(writes(env2), [`archive:${A}/a1`, `unarchive:${A}/a1`]);
});

test('a failed restore is shown (undo_partial) and can be retried; re-marking is possible', async (t) => {
  const { env, id } = await published(t);
  await env.s.done.mark(id, 'potrebuje.0');
  env.gmail.fail(B, 'unarchive', 'http500', { id: 'b1' });
  const u = await env.s.done.undo(id, 'potrebuje.0');
  assert.equal(u.status, 'undo_partial');
  assert.deepEqual(u.sources.map((s) => s.restore), ['restored', 'failed']);
  assert.ok(inbox(env, A, 'a1') && !inbox(env, B, 'b1'));
  // Mark again from here: a1 is archived again, b1 is still out (removed by this operation).
  const again = await env.s.done.mark(id, 'potrebuje.0');
  assert.equal(again.status, 'done');
  assert.ok(!inbox(env, A, 'a1') && !inbox(env, B, 'b1'));
  // And a full undo afterwards restores both.
  const u2 = await env.s.done.undo(id, 'potrebuje.0');
  assert.equal(u2.status, 'undone');
  assert.ok(inbox(env, A, 'a1') && inbox(env, B, 'b1'));
});

test('a read-only grant fails before any request (insufficient_scope); invalid_grant is reported as such', async (t) => {
  const { env, id } = await published(t);
  env.gmail.readOnly.add(B);
  const p = await env.s.done.mark(id, 'potrebuje.0');
  assert.equal(p.status, 'partial');
  assert.equal(p.sources[1].errorCode, 'insufficient_scope');
  assert.ok(!env.gmail.calls.some((c) => c.account === B && c.method === 'POST'));
  env.gmail.readOnly.delete(B);
  env.gmail.fail(B, 'archive', 'invalid_grant');
  assert.equal((await env.s.done.mark(id, 'potrebuje.0')).sources[1].errorCode, 'invalid_grant');
  assert.equal((await env.s.done.mark(id, 'potrebuje.0')).status, 'done');
});

test('persistence across restarts; an interrupted archive is shown as partial and handled exactly', async (t) => {
  const { env, id } = await published(t);
  await env.s.done.mark(id, 'dalsi.1');
  env.restart();
  assert.deepEqual(listed(env, id), ['dalsi.1:done']);

  // Crash after the request for a1 reached Gmail (had_inbox = 1 persisted, result not recorded).
  const now = env.clock.now();
  const op = env.s.db.run("INSERT INTO done_ops (build_id, item_id, status, created_at, updated_at) VALUES (?, 'dalsi.0', 'archiving', ?, ?)",
    id, now, now).lastInsertRowid;
  env.s.db.run(`INSERT INTO done_op_messages (op_id, ref, account, gmail_id, had_inbox, archive, updated_at)
    VALUES (?, '#1', ?, 'a1', 1, 'pending', ?)`, op, A, now);
  env.gmail.removeLabels(A, 'a1', ['INBOX']);
  env.restart();
  const rec = env.s.done.list(id).find((x) => x.itemId === 'dalsi.0')!;
  assert.equal(rec.status, 'partial');
  assert.equal(rec.sources[0].errorCode, 'interrupted');
  const fin = await env.s.done.mark(id, 'dalsi.0');
  assert.equal(fin.sources[0].archive, 'removed', 'removed by this operation, not "already"');
  await env.s.done.undo(id, 'dalsi.0');
  assert.ok(inbox(env, A, 'a1'));
});

test('saved items, their research rows and feedback survive; unknown items are 404; a new mark needs a visible edition', async (t) => {
  const { env, id } = await published(t);
  env.s.saved.save(id, 'potrebuje.0');
  env.s.feedback.add({ editionId: id, type: 'underrated', itemId: 'potrebuje.0' });
  await env.s.done.mark(id, 'potrebuje.0');
  assert.deepEqual(env.s.saved.list().map((x) => x.itemId), ['potrebuje.0']);
  assert.equal(env.s.feedback.list(id).length, 1);
  await env.s.done.undo(id, 'potrebuje.0');
  assert.deepEqual(env.s.saved.list().map((x) => x.itemId), ['potrebuje.0']);

  for (const [e, i] of [[999, 'dalsi.0'], [id, 'dalsi.9'], [id, '../x'], [0, 'dalsi.0']] as const) {
    await assert.rejects(env.s.done.mark(e, i), (err) => isEngineError(err, 'not_found'), `${e}/${i}`);
  }
  await assert.rejects(env.s.done.undo(id, 'dalsi.1'), (err) => isEngineError(err, 'not_found'));
  await env.s.done.mark(id, 'dalsi.0');
  env.clock.advance(72 * H);
  await assert.rejects(env.s.done.mark(id, 'dalsi.1'), (err) => isEngineError(err, 'expired'));
  // Reverting an operation stays possible after the edition expired.
  assert.equal((await env.s.done.undo(id, 'dalsi.0')).status, 'undone');
  assert.ok(inbox(env, A, 'a1'));
});

test('REST: list, POST / DELETE, mutation guards, SSE payload allow-list', async (t) => {
  const { env, id } = await published(t);
  const { createApiServer } = await import('../src/api/server.ts');
  const { createBootstrapService } = await import('../src/bootstrap/bootstrap.ts');
  const { sseFrame } = await import('../src/api/sse.ts');
  const bootstrap = createBootstrapService({ db: env.s.db, sync: env.s.sync, clock: env.clock, artifacts: env.s.artifacts,
    accounts: () => env.gmail.accounts() });
  const api = createApiServer({ queries: env.s.queries, builds: env.s.builds, feedback: env.s.feedback, saved: env.s.saved,
    done: env.s.done, bootstrap, diag: env.s.diag, events: env.s.events, oauth: null, webDir: null, statusIntervalMs: 60_000 });
  const port = await api.listen(await freePort(), '127.0.0.1');
  t.after(() => api.close());

  assert.deepEqual((await call(port, 'GET', `/api/editions/${id}/done`)).json, []);
  const foreign = await call(port, 'POST', `/api/done/${id}/dalsi.1`, { headers: { origin: 'http://evil.test' } });
  assert.equal(foreign.status, 403);
  assert.deepEqual(writes(env), []);
  assert.equal((await call(port, 'POST', `/api/done/${id}/dalsi.1`, { body: { label: 'SPAM' } })).status, 400);
  const post = await call(port, 'POST', `/api/done/${id}/dalsi.1`);
  assert.equal(post.status, 200, post.text);
  assert.equal(post.json.status, 'done');
  assert.deepEqual((await call(port, 'GET', `/api/editions/${id}/done`)).json.map((x: { itemId: string }) => x.itemId), ['dalsi.1']);
  const del = await call(port, 'DELETE', `/api/done/${id}/dalsi.1`);
  assert.equal(del.json.status, 'undone');
  assert.equal((await call(port, 'POST', `/api/done/${id}/dalsi.7`)).json.code, 'not_found');

  assert.equal(sseFrame({ type: 'done_changed', data: { editionId: id, itemId: 'dalsi.1', status: 'done' } }),
    `event: done_changed\ndata: {"editionId":${id},"itemId":"dalsi.1","status":"done"}\n\n`);
  assert.equal(sseFrame({ type: 'done_changed', data: { editionId: id, itemId: 'Text zprávy', status: 'done' } }), null);
});

test('only the done service can archive: no other engine module reaches the inbox port or Gmail writes', () => {
  const root = join(import.meta.dirname, '../src');
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
  const users = files(root).filter((f) => /\.(un)?archive\(|setInbox|GmailInboxPort|inbox:/.test(readFileSync(f, 'utf8')))
    .map((f) => f.slice(root.length + 1).replaceAll('\\', '/')).sort();
  assert.deepEqual(users, ['compose.ts', 'edition/done.ts', 'gmail/port.ts', 'types.ts']);
  // The test tool keeps its read-only Gmail: without inboxWrite the client has no write scope.
  const gmailJs = readFileSync(join(import.meta.dirname, '../../src/gmail.js'), 'utf8');
  assert.match(gmailJs, /scope: inboxWrite \? \[SCOPE, MODIFY_SCOPE\] : \[SCOPE\]/);
  assert.match(gmailJs, /if \(!inboxWrite\) throw/);
});
