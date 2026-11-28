import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { messageFields } from '../../src/message.js';
import { loadLinkKey } from '../src/edition/links.ts';
import { extractMessageLinks, httpTarget, linkId, linksFromHtml } from '../src/text/links.ts';
import { MAX_HTML_LINKS, prepareHtmlLinks } from '../src/text/prepare.ts';
import { createTextPipeline } from '../src/text/pipeline.ts';
import type { InputManifest, RawMessage } from '../src/types.ts';
import { tempDir } from './fakes/tmp.ts';
import { A, at, edition, item, testEngine } from './harness.ts';

// Korekce extrakce a zpřístupnění odkazů (.devdoc/ReMail_Engine_0.1_korekce_odkazy.md §10).

const PRODUCT = 'https://shop.elecrow.example/7-inch-ha-touchscreen?utm_source=nl&k=SECRETVALUE987';
const PRODUCT2 = 'https://shop.elecrow.example/crowpanel-5?utm_source=nl&k=OTHERVALUE555';
const BROWSER = 'https://news.elecrow.example/view/abc';
const UNSUB = 'https://news.elecrow.example/unsubscribe?u=abc';
const TOKEN_LINK = 'https://shop.elecrow.example/account?token=TOKVALUE444';

// Plain alternative long enough to stay the text representation (rules A/B/C unchanged); the product links are only in HTML.
const PLAIN = [
  'Elecrow newsletter',
  '',
  'New arrival this week: the 7 inch Home Assistant Touchscreen, a compact control panel for your smart home with',
  'ESP32 inside, ready for ESPHome. Also back in stock: the CrowPanel five inch display for makers and hobbyists.',
  '',
  `Unsubscribe: ${UNSUB}`,
].join('\n');

const HTML = `<!doctype html><html><head><link rel="stylesheet" href="https://cdn.elecrow.example/style.css"></head><body>
<p><a href="${BROWSER}">View in browser</a></p>
<table><tr>
  <td><h2>7&quot; Home Assistant Touchscreen</h2><p>$59.00</p>
    <a href="${PRODUCT.replace(/&/g, '&amp;')}"><img src="https://img.elecrow.example/btn.png" alt="Shop now"></a></td>
  <td><h2>CrowPanel 5&quot;</h2><p>$39.00</p><a href="${PRODUCT2.replace(/&/g, '&amp;')}" title="CrowPanel 5 inch">Buy</a></td>
</tr></table>
<p><a href="${PRODUCT.replace(/&/g, '&amp;')}">7" Home Assistant Touchscreen</a></p>
<p><a href="mailto:support@elecrow.example">Mail us</a> <a href="javascript:alert(1)">x</a> <a href="/relative">rel</a>
<a href="data:text/html,hi">d</a> <a href="${TOKEN_LINK}">My account</a></p>
<img src="https://t.elecrow.example/open.gif?u=abc" width="1" height="1">
<p><a href="${UNSUB}">Unsubscribe</a></p>
</body></html>`;

const full = (plain: string, html: string) => ({
  id: 'x', payload: { mimeType: 'multipart/alternative', headers: [], parts: [
    { mimeType: 'text/plain', body: { data: Buffer.from(plain).toString('base64url') } },
    { mimeType: 'text/html', body: { data: Buffer.from(html).toString('base64url') } },
  ] },
});

const raw = (o: Partial<RawMessage> = {}): RawMessage => ({ seq: 1, account: A, gmailId: 'e29', internalDate: at('2026-11-26T05:00:00Z'),
  contentStatus: 'ok', from: 'Elecrow <news@elecrow.example>', subject: 'New arrival', body: PLAIN, textExtractionVersion: 2, ...o });

// ── extraction ──

test('HTML link is extracted while text/plain stays the text representation', () => {
  const msg = full(PLAIN, HTML);
  assert.equal(messageFields(msg).body, PLAIN.trim());                    // selection of the text unchanged
  const x = extractMessageLinks(msg);
  assert.equal(x.htmlParts, 1);
  assert.equal(x.partial, false);
  assert.deepEqual(x.links.map((l) => l.href), [BROWSER, PRODUCT, PRODUCT2, TOKEN_LINK, UNSUB]);
});

test('clickable image: alt, title and the enclosing product block are the context; repeated target is merged', () => {
  const links = extractMessageLinks(full(PLAIN, HTML)).links;
  const p = links.find((l) => l.href === PRODUCT)!;
  assert.deepEqual(p.alts, ['Shop now']);
  assert.deepEqual(p.texts, ['7" Home Assistant Touchscreen']);          // the second anchor of the same target
  assert.ok(p.contexts[0].startsWith('7" Home Assistant Touchscreen $59.00'));
  const p2 = links.find((l) => l.href === PRODUCT2)!;
  assert.deepEqual(p2.titles, ['CrowPanel 5 inch']);
  assert.ok(p2.contexts[0].startsWith('CrowPanel 5" $39.00'));
  assert.equal(links.filter((l) => l.href === PRODUCT).length, 1);
});

test('no passive resources or non-http targets; an anchor inside a broad block gets no guessed context', () => {
  const hrefs = extractMessageLinks(full(PLAIN, HTML)).links.map((l) => l.href).join(' ');
  for (const s of ['style.css', 'btn.png', 'open.gif', 'mailto:', 'javascript:', '/relative', 'data:']) assert.ok(!hrefs.includes(s), s);
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'mailto:a@b.c', '/x', '#top', 'ftp://h/x', 'https://exa mple.com']) {
    assert.equal(httpTarget(bad), null, bad);
  }
  const long = 'Lorem ipsum dolor sit amet '.repeat(20);
  const [l] = linksFromHtml(`<div>${long}<a href="https://a.example/x">here</a>${long}</div>`).values();
  assert.deepEqual(l.contexts, []);
  assert.deepEqual(l.texts, ['here']);
});

test('an out-of-line HTML body is not fetched: extraction marked partial', () => {
  const x = extractMessageLinks({ payload: { mimeType: 'multipart/alternative', parts: [
    { mimeType: 'text/plain', body: { data: Buffer.from('a').toString('base64url') } },
    { mimeType: 'text/html', body: { size: 900_000, attachmentId: 'att' } },
  ] } });
  assert.equal(x.partial, true);
  assert.deepEqual(x.links, []);
});

// ── sanitization of the context ──

test('context is sanitized: no URL, forged tokens neutralized, codes redacted; sensitive targets left out', (t) => {
  const key = loadLinkKey(tempDir(t));
  const html = `<a href="https://a.example/1">https://evil.example/path?x=1 Read [URL7] more</a>
    <a href="https://a.example/2">Your code is 483920</a>
    <a href="https://u:p@a.example/3">creds</a>
    <a href="https://a.example/password/reset">Reset</a>
    <a href="https://a.example/4"><img src="https://img/x.png"></a>`;
  const { links, dropped } = prepareHtmlLinks(raw(), { isAuth: false }, [...linksFromHtml(html).values()], key);
  assert.equal(dropped, 0);
  assert.deepEqual(links.map((l) => l.href), ['https://a.example/1', 'https://a.example/2', 'https://a.example/4']);
  assert.equal(links[0].line, 'odkaz „Read ［ＵＲＬ7］ more“');
  assert.equal(links[1].line, 'odkaz „Your code is [KÓD]“');
  assert.equal(links[2].line, '(bez popisku)');
  assert.equal(links[0].id, linkId(key, 'https://a.example/1'));
  // Authentication messages get no HTML links at all.
  assert.deepEqual(prepareHtmlLinks(raw({ subject: 'Váš ověřovací kód' }), { isAuth: false }, [...linksFromHtml(html).values()], key).links, []);
});

test(`at most ${MAX_HTML_LINKS} links per message, described ones first`, (t) => {
  const key = loadLinkKey(tempDir(t));
  const html = Array.from({ length: 50 }, (_, i) => (i % 2 ? `<a href="https://a.example/${i}">Item ${i}</a>` : `<a href="https://a.example/${i}"></a>`)).join('');
  const { links, dropped } = prepareHtmlLinks(raw(), { isAuth: false }, [...linksFromHtml(html).values()], key);
  assert.equal(links.length, MAX_HTML_LINKS);
  assert.equal(dropped, 10);
  assert.equal(links.filter((l) => l.pieces.length).length, 25);
});

// ── editor input ──

test('editor input: an HTML-only link gets a new [URLk], a text link keeps its number; no target in the manifest', (t) => {
  const tp = createTextPipeline();
  const key = loadLinkKey(tempDir(t));
  const body = `${PLAIN}\nRead online: ${BROWSER}`;
  const r = raw({ body });
  const prepared = tp.prepare(r, { isAuth: false });
  const htmlLinks = prepareHtmlLinks(r, { isAuth: false }, extractMessageLinks(full(body, HTML)).links, key).links;
  const ei = tp.editorInput({ label: 'mimořádné', at: at('2026-11-26T08:00:00Z'), accounts: [A], unsyncedAccounts: [],
    messages: [{ n: 1, raw: r, prepared, snippets: null, fallback: 'not_candidate', htmlLinks }] });
  const m = ei.manifest;
  // Text: [URL1] unsubscribe (sensitive), [URL2] view in browser. HTML only: product, product 2.
  assert.equal(m.links.URL2.href, BROWSER);
  assert.equal(m.links.URL3.href, '');
  assert.equal(m.links.URL3.id, linkId(key, PRODUCT));
  assert.equal(m.links.URL4.id, linkId(key, PRODUCT2));
  assert.equal(m.links.URL5, undefined);
  assert.match(ei.user, /```\n\n### Technický kontext zprávy #1 – odkazy \(není úsekem\)\n```text\n\[URL2\] odkaz „View in browser“\n\[URL3\] odkaz „7" Home Assistant Touchscreen“ · obrázek „Shop now“ · okolí „7" Home Assistant Touchscreen \$59\.00“\n\[URL4\] odkaz „Buy“ · popis „CrowPanel 5 inch“ · okolí „CrowPanel 5" \$39\.00 Buy“\n```/);
  const everything = JSON.stringify(ei);
  for (const s of ['SECRETVALUE987', 'OTHERVALUE555', 'TOKVALUE444', 'shop.elecrow.example']) assert.ok(!everything.includes(s), s);
});

test('segmented newsletter: a link is attributed to the snippet its description occurs in, otherwise to the message', (t) => {
  const tp = createTextPipeline();
  const key = loadLinkKey(tempDir(t));
  const body = 'PRODUKTY\nNový 7" Home Assistant Touchscreen za 59 dolarů.\n\nDALŠÍ\nCrowPanel 5" je zpět skladem.';
  const r = raw({ body });
  const prepared = tp.prepare(r, { isAuth: false });
  const cut = body.indexOf('DALŠÍ');
  const htmlLinks = prepareHtmlLinks(r, { isAuth: false }, [...linksFromHtml(
    '<a href="https://a.example/p1">7" Home Assistant Touchscreen</a><a href="https://a.example/p2">CrowPanel 5"</a><a href="https://a.example/x">Shop</a>',
  ).values()], key).links;
  const ei = tp.editorInput({ label: 'mimořádné', at: at('2026-11-26T08:00:00Z'), accounts: [A], unsyncedAccounts: [],
    messages: [{ n: 1, raw: r, prepared, snippets: [{ k: 1, start: 0, end: cut }, { k: 2, start: cut, end: body.length }], fallback: null, htmlLinks }] });
  assert.match(ei.user, /\[URL1\] odkaz „7" Home Assistant Touchscreen“ \(úsek #1\.1\)\n\[URL2\] odkaz „CrowPanel 5"“ \(úsek #1\.2\)\n\[URL3\] odkaz „Shop“\n/);
});

// ── end to end: build, verified opening, K návratu, replay, no leak ──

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

async function elecrowEdition(t: Parameters<typeof testEngine>[0]) {
  const env = testEngine(t, { links: true });
  env.deliver(A, { id: 'e29', internalDate: at('2026-11-26T05:00:00Z'), from: 'Elecrow <news@elecrow.example>',
    subject: 'New: 7" Home Assistant Touchscreen', body: PLAIN, html: HTML });
  // Text: [URL1] unsubscribe (sensitive). HTML only: [URL2] view in browser, [URL3] product, [URL4] product 2.
  env.or.push({ content: edition({ zajimave: [item('Elecrow: nový 7" displej pro Home Assistant', ['#1'], {
    summary: 'Nový dotykový panel [URL3].', links: [{ label: 'Prohlédnout produkt', ref: '[URL3]' }] })] }) });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.status, 'published', String(b.fail_detail));
  return { env, id: r.buildId };
}

test('Elecrow: the product link reaches the item and opens only after verification against the original', async (t) => {
  const { env, id } = await elecrowEdition(t);
  const dir = join(env.dir, 'artifacts', 'builds', String(id));
  const user = readFileSync(join(dir, 'user.md'), 'utf8');
  assert.match(user, /\[URL3\] odkaz „7" Home Assistant Touchscreen“ · obrázek „Shop now“/);
  assert.ok(!user.includes('Unsubscribe“'));                               // sensitive: never listed
  const report = JSON.parse(readFileSync(join(dir, 'links.json'), 'utf8'));
  assert.deepEqual({ fetched: report.fetched, withHtml: report.withHtml, failed: report.failed, timedOut: report.timedOut },
    { fetched: 1, withHtml: 1, failed: 0, timedOut: 0 });
  const manifest = JSON.parse(readFileSync(join(dir, 'input.json'), 'utf8')) as InputManifest;
  assert.equal(manifest.formatVersion, 2);
  assert.equal(manifest.links.URL3.href, '');

  const view = env.s.queries.view(id);
  const it = view.sections[2].items[0];
  assert.deepEqual(it.links, [{ label: 'Prohlédnout produkt', ref: '[URL3]', href: null, n: 1, resolve: true }]);
  assert.deepEqual(it.summary[1], { t: 'link', ref: 'URL3', label: '', href: null, resolve: true });

  const before = env.gmail.count('getFull');
  assert.deepEqual(await env.s.links.resolve(id, '[URL3]'), { ok: true, href: new URL(PRODUCT).href });
  assert.equal(env.gmail.count('getFull'), before + 1);                    // read again on the explicit request
  assert.deepEqual(await env.s.links.resolve(id, 'URL4'), { ok: true, href: new URL(PRODUCT2).href });
  const sens = await env.s.links.resolve(id, '[URL1]');
  assert.equal(sens.ok, false);
  assert.equal(!sens.ok && sens.reason, 'unsafe');
  await assert.rejects(env.s.links.resolve(id, '[URL99]'), { code: 'not_found' });
  await assert.rejects(env.s.links.resolve(id, 'javascript:alert(1)'), { code: 'bad_request' });

  assert.equal(env.s.diag.replay(id).identical, true);                     // deterministic, no Gmail
  assert.equal(env.gmail.count('getFull'), before + 2);

  // No target of the HTML part anywhere on disk: database, WAL, artifacts, key file.
  assert.deepEqual(scan(env.dir, ['SECRETVALUE987', 'OTHERVALUE555', 'TOKVALUE444', '7-inch-ha-touchscreen', 'crowpanel-5']), []);
});

test('changed or missing original, Gmail error: a clear fallback to Gmail', async (t) => {
  const { env, id } = await elecrowEdition(t);
  env.gmail.fail(A, 'getFull', 'http500');
  const err = await env.s.links.resolve(id, '[URL3]');
  assert.deepEqual(err, { ok: false, reason: 'unavailable', gmailUrl: `https://mail.google.com/mail/?authuser=${encodeURIComponent(A)}#all/e29` });
  env.gmail.seed(A, { id: 'e29', internalDate: at('2026-11-26T05:00:00Z'), body: PLAIN, html: HTML.replaceAll('SECRETVALUE987', 'CHANGED') });
  assert.equal((await env.s.links.resolve(id, '[URL3]') as { reason: string }).reason, 'mismatch');
  env.gmail.remove(A, 'e29');
  assert.equal((await env.s.links.resolve(id, '[URL3]') as { reason: string }).reason, 'unavailable');
});

test('K návratu: a saved item keeps its links resolvable after the edition expired; other links stay closed', async (t) => {
  const { env, id } = await elecrowEdition(t);
  env.s.saved.save(id, 'zajimave.0');
  env.clock.advance(73 * 3_600_000);
  await assert.rejects(env.s.links.resolve(id, '[URL3]'), { code: 'expired' });
  assert.deepEqual(await env.s.links.resolve(id, '[URL3]', 'zajimave.0'), { ok: true, href: new URL(PRODUCT).href });
  await assert.rejects(env.s.links.resolve(id, '[URL4]', 'zajimave.0'), { code: 'not_found' });
  env.s.saved.remove(id, 'zajimave.0');
  await assert.rejects(env.s.links.resolve(id, '[URL3]', 'zajimave.0'), { code: 'expired' });
});

test('unavailable originals at build time never block the edition; the degradation is recorded', async (t) => {
  const env = testEngine(t, { links: true });
  env.deliver(A, { id: 'e29', internalDate: at('2026-11-26T05:00:00Z'), body: PLAIN, html: HTML });
  // The content itself is already synced: the next getFull calls (links) fail.
  await env.s.sync.syncAll();
  env.gmail.fail(A, 'getFull', 'http500', { id: 'e29', times: 5 });
  env.or.push({ content: edition({ dalsi: [item('Elecrow', ['#1'])] }) });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.status, 'published', String(b.fail_detail));
  const timings = JSON.parse(String(b.timings_json));
  assert.equal(timings.links.failed, 1);
  const user = readFileSync(join(env.dir, 'artifacts', 'builds', String(r.buildId), 'user.md'), 'utf8');
  assert.ok(!user.includes('Technický kontext zprávy #1 – odkazy'));
});

test('older editions (manifest v1 without link ids) render exactly as before', () => {
  const tp = createTextPipeline();
  void tp;
  const manifest = { formatVersion: 1, prepVersion: 1, promptSha256: 'p', schemaSha256: 's', profileSha256: 'f', segConfigSha256: 'c',
    refs: [{ n: 1, seq: 1, account: A, gmailId: 'g', internalDate: 0, from: 'f', subject: 's', contentStatus: 'ok', snippets: null, fallback: null }],
    links: { URL1: { n: 1, local: 1, href: 'https://a.example/', sensitive: false } } } as InputManifest;
  return import('../src/edition/assemble.ts').then(({ ASSEMBLERS }) => {
    const out = { rubriky: { stalo_se: [item('T', ['#1'], { summary: 'x [URL1]', links: [{ label: 'L', ref: '[URL1]' }] })], potrebuje: [], zajimave: [], dalsi: [] } };
    const meta = { buildId: 1, publishedAt: 0, label: 'ranní', trigger: 'adhoc' as const, messageCount: 1, accounts: [A], incompleteAccounts: [], unavailableCount: 0 };
    const v1 = ASSEMBLERS[1](out, manifest, meta);
    assert.deepEqual(v1.sections[0].items[0].links, [{ label: 'L', ref: '[URL1]', href: 'https://a.example/' }]);
    assert.deepEqual(v1.sections[0].items[0].summary[1], { t: 'link', ref: 'URL1', label: '', href: 'https://a.example/' });
    assert.equal(v1.assemblerVersion, 1);
  });
});
