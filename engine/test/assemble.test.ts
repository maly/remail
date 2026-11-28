import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from '../src/artifacts.ts';
import { ASSEMBLERS, citedBy, safeHref, toSegs, type AssembleMeta } from '../src/edition/assemble.ts';
import type { EditionOutputV2, InputManifest } from '../src/types.ts';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// Deterministic assembly and editorial synthesis (§14 Redakční syntéza): several items from one message, one item from
// several messages and snippets, clickable sources, URLs restored only from the local map and only when safe.

const manifest: InputManifest = {
  formatVersion: 1, prepVersion: 1, promptSha256: 'p', schemaSha256: 's', profileSha256: 'f', segConfigSha256: 'c',
  refs: [
    { n: 1, seq: 11, account: 'a@x', gmailId: 'g1', internalDate: 100, from: 'Obec', subject: 'Voda', contentStatus: 'ok', snippets: null, fallback: null },
    { n: 2, seq: 12, account: 'b@x', gmailId: 'g2', internalDate: 200, from: 'Zpravodaj', subject: 'Listopad', contentStatus: 'ok',
      snippets: [{ k: 1, start: 0, end: 3 }, { k: 2, start: 3, end: 6 }], fallback: null },
  ],
  links: {
    URL1: { n: 1, local: 1, href: 'https://obec.example.cz/deska', sensitive: false },
    URL2: { n: 1, local: 2, href: '', sensitive: true },
    URL3: { n: 2, local: 1, href: 'javascript:alert(1)', sensitive: false },
    URL4: { n: 2, local: 2, href: 'https://user:pw@example.com/x', sensitive: false },
    URL5: { n: 2, local: 3, href: 'https://example.org/zpravodaj', sensitive: false },
  },
};
const meta: AssembleMeta = { buildId: 7, publishedAt: 1000, label: 'ranní', trigger: 'scheduled', messageCount: 2, accounts: ['a@x', 'b@x'],
  incompleteAccounts: [], unavailableCount: 0 };

const output: EditionOutputV2 = { rubriky: {
  stalo_se: [
    { title: 'Nepoteče voda', summary: 'Oprava vodovodu [URL1], přihlášení [URL2]. Kód [KÓD].', detail: '', sources: ['#1'], links: [{ label: 'Deska', ref: '[URL1]' }] },
    { title: 'Obec mění svoz', summary: 'Druhé sdělení ze stejné zprávy.', detail: '', sources: ['#1'], links: [] },
  ],
  potrebuje: [],
  zajimave: [{ title: 'Standard a webinář', summary: 'Shrnuto ze dvou zdrojů [URL5].', detail: 'Pozor [URL3] a [URL4].',
    sources: ['#1', '#2.1', '#2.2'], links: [{ label: 'Zpravodaj', ref: '[URL5]' }, { label: 'Zlé', ref: '[URL3]' }] }],
  dalsi: [],
} };

test('assembler: fixed sections, item order and ids, many-to-one and one-to-many, citedBy', () => {
  const v = ASSEMBLERS[1](output, manifest, meta);
  assert.deepEqual(v.sections.map((s) => [s.key, s.title]), [
    ['stalo_se', 'Co se stalo a měl bych o tom vědět?'], ['potrebuje', 'Co ode mě někdo potřebuje?'],
    ['zajimave', 'Co by mě mohlo zajímat?'], ['dalsi', 'Co dalšího přišlo?']]);
  assert.deepEqual(v.sections[0].items.map((i) => i.id), ['stalo_se.0', 'stalo_se.1']);
  const syn = v.sections[2].items[0];
  assert.deepEqual(syn.sources.map((s) => [s.ref, s.n, s.k]), [['#1', 1, null], ['#2.1', 2, 1], ['#2.2', 2, 2]]);
  assert.equal(syn.sources[1].gmailUrl, 'https://mail.google.com/mail/?authuser=b%40x#all/g2');
  assert.equal(syn.sources[1].receivedAt, 200);
  assert.deepEqual(Object.fromEntries(citedBy(v)), { 1: ['stalo_se.0', 'stalo_se.1', 'zajimave.0'], 2: ['zajimave.0'] });
  assert.equal(v.buildId, 7);
  assert.equal(v.assemblerVersion, 1);
});

test('assembler restores hrefs only from the manifest and only for safe http(s) targets', () => {
  const v = ASSEMBLERS[1](output, manifest, meta);
  const first = v.sections[0].items[0];
  assert.deepEqual(first.summary, [
    { t: 'text', v: 'Oprava vodovodu ' }, { t: 'link', ref: 'URL1', label: '', href: 'https://obec.example.cz/deska' },
    { t: 'text', v: ', přihlášení ' }, { t: 'link', ref: 'URL2', label: '', href: null },   // sensitive
    { t: 'text', v: '. Kód [KÓD].' }]);                                                     // [KÓD] stays text
  const syn = v.sections[2].items[0];
  assert.deepEqual(syn.detail.filter((s) => s.t === 'link').map((s) => (s as { href: unknown }).href), [null, null]); // javascript:, user:pw@
  assert.deepEqual(syn.links, [{ label: 'Zpravodaj', ref: '[URL5]', href: 'https://example.org/zpravodaj' }, { label: 'Zlé', ref: '[URL3]', href: null }]);
  for (const h of ['javascript:alert(1)', 'data:text/html,x', 'mailto:a@b', '//evil.example', 'https://a b', 'https://x/\u0007', 'ftp://x']) {
    assert.equal(safeHref(h), null, h);
  }
  assert.equal(safeHref('https://ok.example/a?b=1'), 'https://ok.example/a?b=1');
  assert.deepEqual(toSegs('bez odkazu https://raw.example', manifest.links), [{ t: 'text', v: 'bez odkazu https://raw.example' }]);
});

test('assembler is deterministic and makes no editorial decisions (nothing dropped, reordered or merged)', () => {
  const a = canonicalJson(ASSEMBLERS[1](output, manifest, meta));
  const b = canonicalJson(ASSEMBLERS[1](structuredClone(output), structuredClone(manifest), { ...meta }));
  assert.equal(a, b);
  const v = JSON.parse(a);
  assert.equal(v.sections.reduce((n: number, s: { items: unknown[] }) => n + s.items.length, 0), 3);
});

// ── end to end: real text pipeline, real segmentation cache, >9 links before a segmented newsletter ──

async function newsletterEnv(t: Parameters<typeof testEngine>[0]): Promise<{ env: Env; cuts: number[] }> {
  const env = testEngine(t);
  const links = Array.from({ length: 9 }, (_, i) => `https://example.com/p/${i + 1}`).join('\n');
  env.deliver(A, { id: 'many', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Seznam odkazů', body: `Odkazy:\n${links}` });
  env.deliver(B, { id: 'news', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Zpravodaj listopad',
    body: 'ÚVODNÍK\nTento měsíc o bezpečnosti sítí https://example.org/uvod\n\nKRÁTCE\nNový standard zásuvek https://example.org/standard\n\nAKCE\nWebinář o zálohování https://example.org/webinar' });
  await env.s.sync.syncAll();
  const seqs = env.s.db.all<{ seq: number; gmail_id: string }>('SELECT seq, gmail_id FROM messages ORDER BY seq');
  for (const m of seqs) {
    const call = env.s.db.run(
      `INSERT INTO model_calls (kind, provider, model, endpoint, config_sha256, status, boot_id, started_at, message_seq)
       VALUES ('jev', 'typesafe', 'jev-1.14.0', 'x', 'c', 'ok', 'b', 0, ?)`, m.seq).lastInsertRowid;
    const news = m.gmail_id === 'news';
    env.s.db.run(`INSERT INTO jev_results (message_seq, call_id, status, jev_input_version, message_type, multiple_topics, answers_json, created_at)
      VALUES (?, ?, 'ok', 2, ?, ?, '{}', 0)`, m.seq, call, news ? 'Newsletter' : 'Osobní', news ? 'Ano' : 'Ne');
  }
  const cuts = [3, 5];
  env.or.push({ content: JSON.stringify({ cuts }) });
  await env.s.segWorker.runOnce();
  const seg = env.s.db.get<{ status: string }>('SELECT status FROM segmentations')!;
  assert.equal(seg.status, 'ok');
  return { env, cuts };
}

test('synthesis end to end: snippets as sources, links renumbered past [URL9], clickable sources and source detail', async (t) => {
  const { env } = await newsletterEnv(t);
  env.or.push({ content: edition({
    stalo_se: [item('Nový standard', ['#2.2'], { links: [{ label: 'Standard', ref: '[URL11]' }] })],
    zajimave: [
      item('Webinář', ['#2.3'], { summary: 'Webinář o zálohování [URL12].' }),
      item('Odkazy a zpravodaj', ['#1', '#2.1'], { links: [{ label: 'Úvod', ref: '[URL10]' }, { label: 'První', ref: '[URL1]' }] }),
    ],
  }) });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.status, 'published', String(b.fail_detail));

  const dir = join(env.dir, 'artifacts', 'builds', String(r.buildId));
  const user = readFileSync(join(dir, 'user.md'), 'utf8');
  assert.match(user, /## Zpráva #2 \(newsletter rozdělený na 3 úseky\)/);
  // Snippet texts are cut from the local body and renumbered globally: no shifted fragments.
  assert.match(user, /### #2\.1\n```text\nÚVODNÍK\nTento měsíc o bezpečnosti sítí \[URL10\]\n```/);
  assert.match(user, /### #2\.2\n```text\nKRÁTCE\nNový standard zásuvek \[URL11\]\n```/);
  assert.match(user, /### #2\.3\n```text\nAKCE\nWebinář o zálohování \[URL12\]\n```/);

  const view = env.s.queries.view(r.buildId);
  assert.deepEqual(view.sections[0].items[0].links, [{ label: 'Standard', ref: '[URL11]', href: 'https://example.org/standard', n: 2 }]);
  assert.deepEqual(view.sections[2].items[1].sources.map((s) => s.ref), ['#1', '#2.1']);
  const rows = env.s.queries.sources(r.buildId);
  assert.deepEqual(rows.map((s) => [s.ref, s.citedBy, s.snippets]), [['#1', ['zajimave.1'], null], ['#2', ['stalo_se.0', 'zajimave.0', 'zajimave.1'], 3]]);

  const d = env.s.queries.source(r.buildId, '#2.2');
  const body = d.body.map((s) => (s.t === 'text' ? s.v : `[${s.ref}]`)).join('');
  assert.equal(body.slice(d.range!.start, d.range!.end), 'KRÁTCE\nNový standard zásuvek [URL11]\n\n');
  assert.deepEqual(d.body.filter((s) => s.t === 'link').map((s) => (s as { href: string }).href),
    ['https://example.org/uvod', 'https://example.org/standard', 'https://example.org/webinar']);
  assert.equal(env.s.queries.source(r.buildId, '#1').range, null);
  assert.throws(() => env.s.queries.source(r.buildId, '#2.4'), /snippet not found/);
  assert.throws(() => env.s.queries.source(r.buildId, '#3'), /source not found/);
  // The newsletter went in segmented; the plain message is a non-candidate (input.json records the reason).
  const input = JSON.parse(readFileSync(join(dir, 'input.json'), 'utf8')) as InputManifest;
  assert.deepEqual(input.refs.map((x) => [x.n, x.fallback, x.snippets?.length ?? null]), [[1, 'not_candidate', null], [2, null, 3]]);
});

test('segmentation fallback reasons are recorded and the editor gets the whole body', async (t) => {
  const env = testEngine(t);
  env.deliver(A, { id: 'n1', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Zpravodaj A', body: 'ÚVOD\nText jedna.\n\nDRUHÉ\nText dvě.' });
  env.deliver(A, { id: 'n2', internalDate: at('2026-11-26T05:30:00Z'), subject: 'Zpravodaj B', body: 'ÚVOD\nText tři.\n\nDRUHÉ\nText čtyři.' });
  env.deliver(A, { id: 'n3', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Zpravodaj C', body: 'ÚVOD\nText pět.\n\nDRUHÉ\nText šest.' });
  env.deliver(A, { id: 'plain', internalDate: at('2026-11-26T06:30:00Z'), subject: 'Bez Jevu', body: 'Krátká zpráva.' });
  await env.s.sync.syncAll();
  const seq = (id: string) => env.s.db.get<{ seq: number }>('SELECT seq FROM messages WHERE gmail_id = ?', id)!.seq;
  const jevNewsletter = (id: string) => {
    const call = env.s.db.run(`INSERT INTO model_calls (kind, provider, model, endpoint, config_sha256, status, boot_id, started_at, message_seq)
      VALUES ('jev', 'typesafe', 'jev-1.14.0', 'x', 'c', 'ok', 'b', 0, ?)`, seq(id)).lastInsertRowid;
    env.s.db.run(`INSERT INTO jev_results (message_seq, call_id, status, jev_input_version, message_type, multiple_topics, answers_json, created_at)
      VALUES (?, ?, 'ok', 2, 'Newsletter', 'Ano', '{}', 0)`, seq(id), call);
  };
  // Newest first: n3 → invalid cuts, n2 → HTTP 500. n1 becomes a candidate only afterwards (segmentation pending).
  jevNewsletter('n2');
  jevNewsletter('n3');
  env.or.push({ content: JSON.stringify({ cuts: [5, 1] }) }, { httpStatus: 500 });
  await env.s.segWorker.runOnce();
  jevNewsletter('n1');
  assert.deepEqual(env.s.db.all<{ status: string }>('SELECT status FROM segmentations ORDER BY status').map((r) => r.status), ['error', 'invalid']);
  env.or.push({ content: edition({ dalsi: [item('Zpravodaje', ['#1', '#2', '#3', '#4'])] }) });
  const r = await env.run() as { buildId: number };
  assert.equal(env.build(r.buildId).status, 'published', String(env.build(r.buildId).fail_detail));
  const input = JSON.parse(readFileSync(join(env.dir, 'artifacts', 'builds', String(r.buildId), 'input.json'), 'utf8')) as InputManifest;
  assert.deepEqual(input.refs.map((x) => x.fallback), ['seg_pending', 'seg_error', 'seg_invalid', 'jev_missing']);
  const user = readFileSync(join(env.dir, 'artifacts', 'builds', String(r.buildId), 'user.md'), 'utf8');
  for (const txt of ['Text jedna.', 'Text čtyři.', 'Text šest.', 'Krátká zpráva.']) assert.ok(user.includes(txt), txt);
  assert.deepEqual(JSON.parse(env.build(r.buildId).timings_json!).metrics.fallbacks,
    { seg_pending: 1, seg_error: 1, seg_invalid: 1, jev_missing: 1 });
});
