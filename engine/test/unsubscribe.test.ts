import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { linkId } from '../src/text/links.ts';
import { findUnsubscribe, headerTargets, isUnsubscribePhrase, unsubscribeCandidates } from '../src/text/unsubscribe.ts';
import { A, at, edition, item, testEngine } from './harness.ts';

// V0.2 "Odhlášení newsletteru" (.devdoc/ReMail_V0.2_Odhlaseni_newsletteru_zadani.md).

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const msg = (o: { headers?: Array<{ name: string; value: string }>; plain?: string; html?: string }) => ({
  id: 'x',
  payload: o.html === undefined
    ? { mimeType: 'text/plain', headers: o.headers ?? [], body: { data: b64(o.plain ?? '') } }
    : { mimeType: 'multipart/alternative', headers: o.headers ?? [], parts: [
      { mimeType: 'text/plain', body: { data: b64(o.plain ?? '') } }, { mimeType: 'text/html', body: { data: b64(o.html) } }] },
});

const HDR = 'https://list.example/u/TOKENHDR111';
const HTML_UNSUB = 'https://news.example/odhlaseni?u=TOKENHTML222';
const TEXT_UNSUB = 'https://news.example/stop?u=TOKENTEXT333';

// ── detection ──

test('List-Unsubscribe: http(s) entries only, the header wins over the body', () => {
  assert.deepEqual(headerTargets(`<mailto:u@list.example?subject=unsub>, < ${HDR} >`), [HDR]);
  assert.deepEqual(headerTargets('<mailto:u@list.example>'), []);
  const m = msg({ headers: [{ name: 'list-unsubscribe', value: `<mailto:x@y.example>, <${HDR}>` }],
    plain: 'Newsletter', html: `<p><a href="${HTML_UNSUB}">Odhlásit odběr</a></p>` });
  assert.deepEqual(findUnsubscribe(m), { href: HDR, source: 'header' });
  assert.deepEqual(unsubscribeCandidates(m).map((c) => c.source), ['header', 'html']);
  // Only a mailto: header → the body decides.
  const onlyMail = msg({ headers: [{ name: 'List-Unsubscribe', value: '<mailto:x@y.example>' }], plain: 'x',
    html: `<a href="${HTML_UNSUB}">Unsubscribe</a>` });
  assert.deepEqual(findUnsubscribe(onlyMail), { href: HTML_UNSUB, source: 'html' });
});

test('HTML: own text, alt or title first, then the surrounding block, then the target path; document order within', () => {
  const html = `
    <p><a href="https://news.example/clanek">Číst dál</a></p>
    <p>Nechcete už dostávat tyto e-maily? Můžete se odhlásit z odběru <a href="https://news.example/ctx?u=1">zde</a>.</p>
    <p><a href="https://news.example/unsubscribe/abc"><img src="https://img.example/x.png"></a></p>
    <p><a href="${HTML_UNSUB}" title="Zrušit odběr"><img src="https://img.example/y.png" alt=""></a></p>`;
  assert.deepEqual(unsubscribeCandidates(msg({ plain: 'x', html })).map((c) => c.href),
    [HTML_UNSUB, 'https://news.example/ctx?u=1', 'https://news.example/unsubscribe/abc']);
  // Language variants and a bare footer link.
  for (const t of ['Unsubscribe here', 'Odhlásit', 'Odhlásit se z odběru novinek', 'Odhlásiť z odberu', 'Newsletter abbestellen',
    'Se désabonner', 'Darse de baja', 'Disiscriviti', 'Opt-out']) {
    assert.ok(findUnsubscribe(msg({ plain: 'x', html: `<a href="https://n.example/a">${t}</a>` })), t);
  }
});

test('"odhlásit" meaning sign-out, mailto and javascript links are not unsubscribe links', () => {
  const html = `<a href="https://bank.example/logout">Odhlásit se ze všech zařízení</a>
    <a href="mailto:unsubscribe@n.example">Unsubscribe</a><a href="javascript:alert(1)">Odhlásit odběr</a>`;
  assert.equal(findUnsubscribe(msg({ plain: 'Bezpečnostní upozornění', html })), null);
  assert.equal(isUnsubscribePhrase('Odhlášení proběhlo, přihlaste se znovu'), false);
  assert.equal(isUnsubscribePhrase('Odhlášení z odběru'), true);
});

test('plain text: the URL on the line of the phrase or on the next non-empty line', () => {
  assert.deepEqual(findUnsubscribe(msg({ plain: `Ahoj\n\nOdhlásit odběr: ${TEXT_UNSUB}` })), { href: TEXT_UNSUB, source: 'text' });
  assert.deepEqual(findUnsubscribe(msg({ plain: `Pro odhlášení z odběru klikněte na odkaz:\n\n${TEXT_UNSUB}\nhttps://n.example/other` })),
    { href: TEXT_UNSUB, source: 'text' });
  assert.equal(findUnsubscribe(msg({ plain: 'Odhlásit odběr můžete v nastavení účtu na n.example' })), null);   // bare domain
  assert.equal(findUnsubscribe(msg({ plain: 'Bez odkazu.' })), null);
  assert.equal(findUnsubscribe(null), null);
  assert.equal(findUnsubscribe({ payload: { mimeType: 'text/html', body: { size: 10 } } }), null);    // body not inline
});

// ── sync, offer in the feedback dialog, verified opening ──

function scan(dir: string, needles: string[]): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      const bytes = readFileSync(p).toString('latin1');
      for (const n of needles) if (bytes.includes(n)) hits.push(`${p}: ${n}`);
    }
  };
  walk(dir);
  return hits;
}

const NEWS_PLAIN = 'Týdenní přehled novinek z oboru, nové produkty, akce a pozvánky na konference pro naše odběratele a čtenáře.';

async function newsletterEdition(t: Parameters<typeof testEngine>[0], o: { links?: boolean } = {}) {
  const env = testEngine(t, { links: o.links ?? false });
  env.deliver(A, { id: 'n1', internalDate: at('2026-11-26T05:00:00Z'), from: 'Alfa Novinky <news@alfa.example>', subject: 'Alfa týden',
    body: NEWS_PLAIN, headers: [{ name: 'List-Unsubscribe', value: `<mailto:u@alfa.example>, <${HDR}>` }] });
  env.deliver(A, { id: 'n2', internalDate: at('2026-11-26T05:10:00Z'), from: 'Beta <info@beta.example>', subject: 'Beta',
    body: NEWS_PLAIN, html: `<p>${NEWS_PLAIN}</p><p><a href="${HTML_UNSUB}">Odhlásit odběr</a></p>` });
  env.deliver(A, { id: 'n3', internalDate: at('2026-11-26T05:20:00Z'), from: 'Alfa Novinky <news@alfa.example>', subject: 'Alfa 2',
    body: `${NEWS_PLAIN}\n\nUnsubscribe: ${TEXT_UNSUB}` });
  env.deliver(A, { id: 'p1', internalDate: at('2026-11-26T05:30:00Z'), from: 'Kolega <k@firma.example>', subject: 'Porada',
    body: 'Zítra v devět porada.' });
  env.or.push({ content: edition({
    zajimave: [item('Novinky Alfa a Beta', ['#1', '#2', '#3', '#4']), item('Porada', ['#4'])],
  }) });
  const r = await env.run() as { buildId: number };
  assert.equal(env.build(r.buildId).status, 'published');
  return { env, id: r.buildId };
}

test('the sync records only the HMAC and the source of the detected link, never the target', async (t) => {
  const { env } = await newsletterEdition(t);
  const rows = env.s.db.all<{ gmail_id: string; link_id: string | null; source: string | null; version: number }>(
    `SELECT m.gmail_id, u.link_id, u.source, u.version FROM message_unsubscribe u JOIN messages m ON m.seq = u.seq ORDER BY m.gmail_id`);
  assert.deepEqual(rows.map((r) => [r.gmail_id, r.source, r.version]), [['n1', 'header', 1], ['n2', 'html', 1], ['n3', 'text', 1], ['p1', null, 1]]);
  assert.ok(rows.every((r) => r.link_id === null || /^[A-Za-z0-9_-]{43}$/.test(r.link_id)));
  // The header and HTML targets exist nowhere on disk (the plain text of n3 is stored as the message itself).
  assert.deepEqual(scan(env.dir, ['TOKENHDR111', 'TOKENHTML222']), []);
});

test('the dialog offer: newsletters of the item with a link, one per sender, without any Gmail call', async (t) => {
  const { env, id } = await newsletterEdition(t);
  const before = env.gmail.count('getFull');
  const opts = env.s.unsubscribe.options(id, 'zajimave.0');
  assert.equal(env.gmail.count('getFull'), before);
  // Alfa twice (n1 header, n3 text) → its newest message n3; Beta; the colleague without a link is not offered.
  assert.deepEqual(opts, [
    { ref: '#3', from: 'Alfa Novinky <news@alfa.example>', source: 'text' },
    { ref: '#2', from: 'Beta <info@beta.example>', source: 'html' },
  ]);
  assert.deepEqual(env.s.unsubscribe.options(id, 'zajimave.1'), []);
  assert.throws(() => env.s.unsubscribe.options(id, 'zajimave.9'), { code: 'not_found' });
  assert.throws(() => env.s.unsubscribe.options(999, 'zajimave.0'), { code: 'not_found' });
  env.clock.advance(73 * 3_600_000);
  assert.throws(() => env.s.unsubscribe.options(id, 'zajimave.0'), { code: 'expired' });
});

test('a click reads the original again and returns the target with the matching HMAC; fallbacks otherwise', async (t) => {
  const { env, id } = await newsletterEdition(t);
  const before = env.gmail.count('getFull');
  assert.deepEqual(await env.s.unsubscribe.resolve(id, 'zajimave.0', '#2'), { ok: true, href: HTML_UNSUB });
  assert.deepEqual(await env.s.unsubscribe.resolve(id, 'zajimave.0', '#3'), { ok: true, href: TEXT_UNSUB });
  assert.equal(env.gmail.count('getFull'), before + 2);
  await assert.rejects(env.s.unsubscribe.resolve(id, 'zajimave.0', '#1'), { code: 'not_found' });   // deduplicated
  await assert.rejects(env.s.unsubscribe.resolve(id, 'zajimave.0', '#4'), { code: 'not_found' });   // no link
  await assert.rejects(env.s.unsubscribe.resolve(id, 'zajimave.1', '#2'), { code: 'not_found' });   // not a source of the item

  const gmailUrl = `https://mail.google.com/mail/?authuser=${encodeURIComponent(A)}#all/n2`;
  env.gmail.fail(A, 'getFull', 'http500');
  assert.deepEqual(await env.s.unsubscribe.resolve(id, 'zajimave.0', '#2'), { ok: false, reason: 'unavailable', gmailUrl });
  env.gmail.seed(A, { id: 'n2', internalDate: at('2026-11-26T05:10:00Z'), body: NEWS_PLAIN,
    html: `<a href="${HTML_UNSUB.replace('222', '999')}">Odhlásit odběr</a>` });
  assert.deepEqual(await env.s.unsubscribe.resolve(id, 'zajimave.0', '#2'), { ok: false, reason: 'mismatch', gmailUrl });
  env.gmail.remove(A, 'n2');
  assert.deepEqual(await env.s.unsubscribe.resolve(id, 'zajimave.0', '#2'), { ok: false, reason: 'unavailable', gmailUrl });
});

test('a message synced before detection gets its record when a build reads the original for links', async (t) => {
  const { env } = await newsletterEdition(t, { links: true });
  env.deliver(A, { id: 'n5', internalDate: at('2026-11-26T06:00:00Z'), body: NEWS_PLAIN,
    html: `<p>${NEWS_PLAIN}</p><a href="${HTML_UNSUB}">Unsubscribe</a>` });
  await env.s.sync.syncAll();
  const seq = env.s.db.get<{ seq: number }>("SELECT seq FROM messages WHERE gmail_id = 'n5'")!.seq;
  env.s.db.run('DELETE FROM message_unsubscribe WHERE seq = ?', seq);             // as if synced before schema v10
  env.or.push({ content: edition({ dalsi: [item('Další', ['#1'])] }) });
  await env.run();
  const key = readFileSync(join(env.dir, 'link-hmac.key'));
  assert.deepEqual({ ...env.s.db.get<object>('SELECT link_id, source FROM message_unsubscribe WHERE seq = ?', seq) },
    { link_id: linkId(key, HTML_UNSUB), source: 'html' });
});
