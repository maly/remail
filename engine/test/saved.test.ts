import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SCHEMA_VERSION } from '../src/db.ts';
import { isEngineError } from '../src/errors.ts';
import { call, freePort } from './fakes/http.ts';
import { tempDir } from './fakes/tmp.ts';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// "K návratu": saved editorial items. Identity (editionId, itemId), idempotent save/remove, newest save first, persistent
// across restarts, independent of new editions, and the saved item incl. its sources survives the edition's expiry
// while the rest of the expired edition stays closed. Saving changes no message, delta, feedback, nor calls a model.

const H = 3_600_000;
type T = Parameters<typeof testEngine>[0];

async function published(t: T) {
  const env = testEngine(t);
  env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Schůzka', body: 'Potvrďte účast https://example.org/rsvp' });
  env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Faktura', body: 'Faktura za listopad.' });
  env.or.push({ content: edition({
    potrebuje: [item('Potvrdit účast', ['#1'], { links: [{ label: 'Odpovědět', ref: '[URL1]' }] })],
    dalsi: [item('Faktura', ['#2']), item('Ostatní', ['#2'])],
  }) });
  const r = await env.run() as { buildId: number };
  return { env, id: r.buildId };
}

// Everything the feature must not touch.
const untouched = (env: Env) => JSON.stringify(['messages', 'builds', 'build_messages', 'model_calls', 'budget_ledger', 'feedback',
  'jev_results'].map((tbl) => env.s.db.all(`SELECT * FROM ${tbl} ORDER BY rowid`)));
const keys = (env: Env) => env.s.saved.list().map((s) => `${s.editionId}/${s.itemId}`);

test('save shows the exact item in the collection; repeated save is idempotent; nothing else changes', async (t) => {
  const { env, id } = await published(t);
  const before = untouched(env);
  const calls = env.editorCalls();
  const view = env.s.queries.view(id);
  const original = view.sections.find((s) => s.key === 'potrebuje')!.items[0];

  const first = env.s.saved.save(id, 'potrebuje.0');
  assert.deepEqual(first.item, original);                    // exact title, summary, detail, sources, links
  assert.equal(first.edition.publishedAt, view.publishedAt);
  assert.equal(first.edition.label, view.label);
  env.clock.advance(60_000);
  const again = env.s.saved.save(id, 'potrebuje.0');
  assert.equal(again.savedAt, first.savedAt);                 // no duplicate, no move
  assert.deepEqual(keys(env), [`${id}/potrebuje.0`]);
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM saved_items')!.n, 1);
  assert.equal(env.s.seen.filter((e) => e.type === 'saved_changed').length, 1);   // only a real change is announced

  env.s.saved.remove(id, 'potrebuje.0');
  assert.deepEqual(env.s.saved.remove(id, 'potrebuje.0'), { removed: false });  // idempotent
  assert.deepEqual(keys(env), []);
  assert.equal(untouched(env), before);
  assert.equal(env.editorCalls(), calls);
  assert.equal(env.or.bodies.length, calls);
});

test('newest save first; re-saving after removal moves the item to the top', async (t) => {
  const { env, id } = await published(t);
  for (const it of ['dalsi.0', 'potrebuje.0', 'dalsi.1']) {
    env.s.saved.save(id, it);
    env.clock.advance(1000);
  }
  assert.deepEqual(keys(env), [`${id}/dalsi.1`, `${id}/potrebuje.0`, `${id}/dalsi.0`]);
  env.s.saved.remove(id, 'dalsi.0');
  env.s.saved.save(id, 'dalsi.0');
  assert.deepEqual(keys(env), [`${id}/dalsi.0`, `${id}/dalsi.1`, `${id}/potrebuje.0`]);
  // Same millisecond: the later save still wins.
  env.s.saved.remove(id, 'potrebuje.0');
  env.s.saved.save(id, 'potrebuje.0');
  assert.equal(keys(env)[0], `${id}/potrebuje.0`);
});

test('a new edition and a restart leave the collection and its order unchanged', async (t) => {
  const { env, id } = await published(t);
  env.s.saved.save(id, 'dalsi.0');
  env.clock.advance(1000);
  env.s.saved.save(id, 'potrebuje.0');
  const list = JSON.stringify(env.s.saved.list());

  env.deliver(A, { id: 'a2', internalDate: env.clock.now() });
  env.or.push({ content: edition({ dalsi: [item('Nová', ['#1'])] }) });
  const r2 = await env.run() as { buildId: number };
  assert.notEqual(r2.buildId, id);
  assert.equal(JSON.stringify(env.s.saved.list()), list);

  env.restart();
  assert.equal(JSON.stringify(env.s.saved.list()), list);
});

test('after the edition expired the saved item, its sources and safe links stay available; the rest does not', async (t) => {
  const { env, id } = await published(t);
  env.s.saved.save(id, 'potrebuje.0');
  const liveSource = env.s.queries.source(id, '#1');
  env.clock.advance(72 * H);
  assert.throws(() => env.s.queries.view(id), (e) => isEngineError(e, 'expired'));

  const [s] = env.s.saved.list();
  assert.equal(s.itemId, 'potrebuje.0');
  assert.equal(s.item.links[0].href, 'https://example.org/rsvp');
  assert.equal(s.item.sources[0].ref, '#1');
  assert.match(s.item.sources[0].gmailUrl, /^https:\/\/mail\.google\.com\//);
  assert.deepEqual(env.s.saved.source(id, 'potrebuje.0', '#1'), liveSource);  // the same masked detail as before expiry

  // Other sources and items of the expired edition stay closed, and so does saving them.
  assert.throws(() => env.s.saved.source(id, 'potrebuje.0', '#2'), (e) => isEngineError(e, 'not_found'));
  assert.throws(() => env.s.saved.source(id, 'dalsi.0', '#2'), (e) => isEngineError(e, 'not_found'));
  assert.throws(() => env.s.saved.save(id, 'dalsi.0'), (e) => isEngineError(e, 'expired'));
  assert.throws(() => env.s.queries.source(id, '#2'), (e) => isEngineError(e, 'expired'));
  // The edition's build row cannot be deleted while an item is saved (retention must respect the dependency).
  assert.throws(() => env.s.db.run('DELETE FROM builds WHERE id = ?', id), /FOREIGN KEY/);
  // A repeated save of an already saved item stays idempotent, removal still works; a new save needs a visible edition.
  assert.equal(env.s.saved.save(id, 'potrebuje.0').itemId, 'potrebuje.0');
  assert.deepEqual(env.s.saved.remove(id, 'potrebuje.0'), { removed: true });
  assert.throws(() => env.s.saved.source(id, 'potrebuje.0', '#1'), (e) => isEngineError(e, 'not_found'));

});

test('unknown editions, items and malformed ids are 404', async (t) => {
  const { env, id } = await published(t);
  for (const [e, i] of [[999, 'dalsi.0'], [id, 'dalsi.9'], [id, 'nope.0'], [id, '../x'], [0, 'dalsi.0']] as const) {
    assert.throws(() => env.s.saved.save(e, i), (err) => isEngineError(err, 'not_found'), `${e}/${i}`);
  }
  assert.deepEqual(keys(env), []);
});

test('REST: list, idempotent PUT/DELETE, saved source after expiry, mutation guards, SSE invalidation payload', async (t) => {
  const { env, id } = await published(t);
  const { createApiServer } = await import('../src/api/server.ts');
  const { createBootstrapService } = await import('../src/bootstrap/bootstrap.ts');
  const { sseFrame } = await import('../src/api/sse.ts');
  const bootstrap = createBootstrapService({ db: env.s.db, sync: env.s.sync, clock: env.clock, artifacts: env.s.artifacts,
    accounts: () => env.gmail.accounts() });
  const api = createApiServer({ queries: env.s.queries, builds: env.s.builds, feedback: env.s.feedback, saved: env.s.saved, bootstrap,
    diag: env.s.diag, events: env.s.events, oauth: null, webDir: null, statusIntervalMs: 60_000 });
  const port = await api.listen(await freePort(), '127.0.0.1');
  t.after(() => api.close());

  assert.deepEqual((await call(port, 'GET', '/api/saved')).json, []);
  const put = await call(port, 'PUT', `/api/saved/${id}/dalsi.0`);
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.itemId, 'dalsi.0');
  assert.equal((await call(port, 'PUT', `/api/saved/${id}/dalsi.0`)).status, 200);
  assert.equal((await call(port, 'GET', '/api/saved')).json.length, 1);
  // Foreign origin cannot save.
  const foreign = await call(port, 'PUT', `/api/saved/${id}/potrebuje.0`, { headers: { origin: 'http://evil.test' } });
  assert.equal(foreign.status, 403);
  assert.equal((await call(port, 'PUT', `/api/saved/${id}/dalsi.7`)).json.code, 'not_found');

  env.clock.advance(72 * H);
  assert.equal((await call(port, 'GET', `/api/editions/${id}`)).status, 410);
  const src = await call(port, 'GET', `/api/saved/${id}/dalsi.0/sources/${encodeURIComponent('#2')}`);
  assert.equal(src.status, 200, src.text);
  assert.equal(src.json.ref, '#2');
  assert.equal((await call(port, 'GET', `/api/saved/${id}/dalsi.0/sources/${encodeURIComponent('#1')}`)).status, 404);
  assert.equal((await call(port, 'PUT', `/api/saved/${id}/potrebuje.0`)).status, 410);

  const del = await call(port, 'DELETE', `/api/saved/${id}/dalsi.0`);
  assert.deepEqual(del.json, { removed: true });
  assert.deepEqual((await call(port, 'DELETE', `/api/saved/${id}/dalsi.0`)).json, { removed: false });
  assert.deepEqual((await call(port, 'GET', '/api/saved')).json, []);

  assert.equal(sseFrame({ type: 'saved_changed', data: { editionId: id, itemId: 'dalsi.0', saved: true } }),
    `event: saved_changed\ndata: {"editionId":${id},"itemId":"dalsi.0","saved":true}\n\n`);
  assert.equal(sseFrame({ type: 'saved_changed', data: { editionId: id, itemId: 'Text zprávy', saved: true } }), null);
});

test('migration v1 → v5 keeps existing data and state', (t) => {
  const path = join(tempDir(t), 'engine.db');
  const raw = new DatabaseSync(path);
  raw.exec(readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'));
  raw.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '1'), ('probe', '{\"x\":1}')");
  raw.exec("INSERT INTO accounts (account, history_id, status) VALUES ('a@example.test', '42', 'ok')");
  raw.close();
  const db = openDb(path);
  try {
    assert.equal(SCHEMA_VERSION, 10);
    assert.equal(db.schemaVersion, 10);
    assert.deepEqual({ ...db.get<object>('SELECT account, history_id, status FROM accounts') }, { account: 'a@example.test', history_id: '42', status: 'ok' });
    assert.equal(db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'probe'")!.value, '{"x":1}');
    assert.equal(db.get<{ n: number }>('SELECT count(*) AS n FROM saved_items')!.n, 0);
    assert.ok(db.get("SELECT 1 AS x FROM pragma_table_info('message_content') WHERE name = 'last_attempt_at'"), 'v4 adds last_attempt_at');
  } finally {
    db.close();
  }
});
