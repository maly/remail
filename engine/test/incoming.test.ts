import test from 'node:test';
import assert from 'node:assert/strict';
import { call, freePort } from './fakes/http.ts';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// V0.2 "Příchozí pošta" (zadání §5.5): the incoming list (pending, not handled, newest first, at most 200), the login
// panel without handled messages, the handled messages of the last 24 h, StatusDto.incomingRev, REST guards.

type T = Parameters<typeof testEngine>[0];
const CODE = '482913';

async function withMail(t: T) {
  const env = testEngine(t);
  env.deliver(A, { id: 'otp', internalDate: at('2026-11-26T07:50:00Z'), from: 'Banka <noreply@banka.example.com>',
    subject: `Váš ověřovací kód ${CODE}`, body: `Kód pro přihlášení je ${CODE}.` });
  env.deliver(B, { id: 'order', internalDate: at('2026-11-26T07:40:00Z'), from: 'Obchod <info@obchod.example.com>',
    subject: 'Objednávka odeslána', body: 'Balík je na cestě.' });
  await env.s.sync.syncAll();
  return env;
}
const jevAuth = async (env: Env) => {
  env.jev.push({ choices: { message_type: 'Autentizace' } }, { choices: { message_type: 'Newsletter' } });   // newest first
  await env.s.jevWorker.runOnce();
};

test('incoming: pending messages newest first with masked subject and sender; the code never shows, even before Jev', async (t) => {
  const env = await withMail(t);
  const inc = env.s.queries.incoming();
  assert.equal(inc.total, 2);
  assert.deepEqual(inc.items.map((x) => `${x.account}/${x.gmailId}`), [`${A}/otp`, `${B}/order`]);
  assert.ok(!JSON.stringify(inc).includes(CODE), 'the code leaks into the list');
  assert.equal(inc.items[0].auth, true, 'recognised by the subject before Jev classified it');
  assert.equal(inc.items[1].subject, 'Objednávka odeslána');
  assert.match(inc.items[1].from, /Obchod/);
  assert.deepEqual({ receivedAt: inc.items[1].receivedAt, content: inc.items[1].content, auth: inc.items[1].auth },
    { receivedAt: at('2026-11-26T07:40:00Z'), content: 'ok', auth: false });
  await jevAuth(env);
  assert.ok(!JSON.stringify(env.s.queries.incoming()).includes(CODE));
});

test('incoming: a bare code in a subject stays hidden until Jev ran; Jev classifying a message changes incomingRev', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'ig', internalDate: at('2026-11-26T07:50:00Z'), subject: `Instagram: ${CODE}`, body: 'Ahoj.' });
  await env.s.sync.syncAll();
  assert.ok(!JSON.stringify(env.s.queries.incoming()).includes(CODE), 'no Jev verdict yet: masked like the login panel');
  assert.equal(env.s.queries.incoming().items[0].auth, false, 'the "kód" badge needs Jev or an auth-looking subject');
  const rev = env.s.queries.status().incomingRev;
  env.jev.push({ choices: { message_type: 'Autentizace' } });
  await env.s.jevWorker.runOnce();
  assert.notEqual(env.s.queries.status().incomingRev, rev);
  assert.equal(env.s.queries.incoming().items[0].auth, true);
  assert.ok(!JSON.stringify(env.s.queries.incoming()).includes(CODE));
});

test('incoming: handled messages leave the list; after an edition the list is empty', async (t) => {
  const env = await withMail(t);
  await env.s.done.markMessage(B, 'order');
  assert.deepEqual(env.s.queries.incoming().items.map((x) => x.gmailId), ['otp']);
  env.or.push({ content: edition({ dalsi: [item('Kód', ['#1'])] }) });
  await env.run();
  assert.deepEqual(env.s.queries.incoming(), { total: 0, items: [] });
});

test('incoming: at most 200 items, total counts all', async (t) => {
  const env = testEngine(t);
  for (let i = 0; i < 201; i++) {
    env.deliver(A, { id: `m${String(i).padStart(3, '0')}`, internalDate: at('2026-11-26T05:00:00Z') + i * 1000, subject: `Zpráva ${i}`, body: 'x' });
  }
  await env.s.sync.syncAll();
  const inc = env.s.queries.incoming();
  assert.equal(inc.total, 201);
  assert.equal(inc.items.length, 200);
  assert.equal(inc.items[0].subject, 'Zpráva 200');
});

test('incoming: a message whose content is still retrying is listed with its metadata subject', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'r1', internalDate: at('2026-11-26T07:00:00Z'), subject: 'Faktura', body: 'Text.' });
  env.gmail.fail(A, 'getFull', 'http500', { id: 'r1' });
  await env.s.sync.syncAll();
  const inc = env.s.queries.incoming();
  assert.equal(inc.items[0].content, 'retrying');
  assert.equal(inc.items[0].subject, 'Faktura');
});

test('login panel leaves handled messages out; handled messages of 24 h stay listed after the edition', async (t) => {
  const env = await withMail(t);
  await jevAuth(env);
  assert.deepEqual(env.s.queries.authMessages().map((x) => x.gmailId), ['otp']);
  await env.s.done.markMessage(A, 'otp');
  assert.deepEqual(env.s.queries.authMessages(), []);
  env.or.push({ content: edition({ dalsi: [item('Objednávka', ['#1'])] }) });
  await env.run();
  const done = env.s.queries.doneMessages();
  assert.deepEqual(done.map((x) => `${x.gmailId}:${x.status}:${x.auth}`), ['otp:done:true']);
  assert.ok(!JSON.stringify(done).includes(CODE));
  env.clock.advance(24 * 3_600_000 + 1);
  assert.deepEqual(env.s.queries.doneMessages(), [], '24 h window by the time of handling');
});

test('incomingRev changes on a new message, on handling and on publication, and carries no mail text', async (t) => {
  const env = await withMail(t);
  const r0 = env.s.queries.status().incomingRev;
  assert.match(r0, /^[0-9.:]+$/);
  env.deliver(B, { id: 'new', internalDate: at('2026-11-26T07:55:00Z'), subject: 'Nová', body: 'x' });
  await env.s.sync.syncAll();
  const r1 = env.s.queries.status().incomingRev;
  assert.notEqual(r1, r0);
  await env.s.done.markMessage(B, 'new');
  const r2 = env.s.queries.status().incomingRev;
  assert.notEqual(r2, r1);
  await env.s.done.undoMessage(B, 'new');
  const r3 = env.s.queries.status().incomingRev;
  assert.notEqual(r3, r2);
  env.or.push({ content: edition({ dalsi: [item('Vše', ['#1', '#2', '#3'])] }) });
  await env.run();
  assert.notEqual(env.s.queries.status().incomingRev, r3);
});

test('REST: incoming, done-messages, POST / DELETE done-message, guards and 404', async (t) => {
  const env = await withMail(t);
  const { createApiServer } = await import('../src/api/server.ts');
  const { createBootstrapService } = await import('../src/bootstrap/bootstrap.ts');
  const bootstrap = createBootstrapService({ db: env.s.db, sync: env.s.sync, clock: env.clock, artifacts: env.s.artifacts,
    accounts: () => env.gmail.accounts() });
  const api = createApiServer({ queries: env.s.queries, builds: env.s.builds, feedback: env.s.feedback, saved: env.s.saved,
    done: env.s.done, bootstrap, diag: env.s.diag, events: env.s.events, oauth: null, webDir: null, statusIntervalMs: 60_000 });
  const port = await api.listen(await freePort(), '127.0.0.1');
  t.after(() => api.close());

  assert.equal((await call(port, 'GET', '/api/incoming')).json.total, 2);
  const path = `/api/done-message/${encodeURIComponent(B)}/order`;
  assert.equal((await call(port, 'POST', path, { headers: { origin: 'http://evil.test' } })).status, 403);
  assert.equal((await call(port, 'POST', path, { body: { x: 1 } })).status, 400);
  const post = await call(port, 'POST', path);
  assert.equal(post.status, 200, post.text);
  assert.deepEqual({ status: post.json.status, gmailId: post.json.gmailId }, { status: 'done', gmailId: 'order' });
  assert.ok(!('subject' in post.json), 'the mutation answers with state only');
  assert.deepEqual((await call(port, 'GET', '/api/incoming')).json.items.map((x: { gmailId: string }) => x.gmailId), ['otp']);
  assert.deepEqual((await call(port, 'GET', '/api/done-messages')).json.map((x: { gmailId: string }) => x.gmailId), ['order']);
  assert.equal((await call(port, 'DELETE', path)).json.status, 'undone');
  assert.equal((await call(port, 'POST', `/api/done-message/${encodeURIComponent(B)}/nope`)).status, 404);
});
