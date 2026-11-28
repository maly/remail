// T22/C in the engine: blocker cases ported from spike/t22/scripts/blocks-t22.test.mjs, STRICT cut validation,
// byte-exact reconstruction and URL mapping of snippets into the editor input (§12 rows T22/C and invalid cuts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { blockView, lineKind, makeBlocks, reconstruct, startRule } from '../src/text/t22/blocks.ts';
import { extractCuts, validateCutsStrict } from '../src/text/t22/cuts.ts';
import { createTextPipeline } from '../src/text/pipeline.ts';
import type { EditorMessageInput, PreparedMessage, RawMessage } from '../src/types.ts';
import { fixture, raw } from './fixtures/text/make.ts';

const tp = createTextPipeline();
const wrap = (body: string, links = '') => `## Zpráva #1\n- Předmět: Test\n\n\`\`\`text\n${body}${links}\`\`\`\n`;
const contents = (s: string) => makeBlocks(s).blocks.map((b) => b.content);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// ── blocker v1 (T22 cases) ──

test('T22 blocker: Czech text and emoji; paragraphs split by blank lines', () => {
  const s = wrap('Žluťoučký kůň úpěl ďábelské ódy. 🐴\n\n👋🏽 Ahoj, tady je druhý odstavec.\n');
  assert.deepEqual(contents(s), ['Žluťoučký kůň úpěl ďábelské ódy. 🐴', '👋🏽 Ahoj, tady je druhý odstavec.']);
  assert.equal(reconstruct(s, makeBlocks(s)).fileExact, true);
});

test('T22 blocker: hard-wrapped title stays together, title and text after blank line are separate blocks', () => {
  const s = wrap('WHAT DO CURSOR, OPENAI, ANTHROPIC, SPACEX, ENTIRE, AIRBNB, NVIDIA,\nUBER, AND META HAVE IN COMMON? (SPONSOR) [4]\n\nBuildkite is a CI platform for AI agents and\nhumans alike.\n');
  assert.equal(contents(s).length, 2);
  assert.match(contents(s)[0], /UBER/);
  assert.match(contents(s)[1], /humans alike/);
});

test('T22 blocker: short title directly followed by text splits (over-splitting is safe)', () => {
  const s = wrap('Sign up for Group Labs\nConnect with engineers online to ask questions.\nNovember 18, 9–10 a.m. (PT)\n[URL576]\n');
  assert.deepEqual(contents(s), ['Sign up for Group Labs', 'Connect with engineers online to ask questions.', 'November 18, 9–10 a.m. (PT)\n[URL576]']);
});

test('T22 blocker: contiguous list items are separate blocks, indented continuation stays', () => {
  const s = wrap('Tools:\n* WendyOS – an OS for edge AI\n* Miroir – mirrors your\n  screen to the agent\n- OpenBot\n1. First numbered\n2) Second numbered\n');
  assert.deepEqual(contents(s), ['Tools:', '* WendyOS – an OS for edge AI', '* Miroir – mirrors your\n  screen to the agent', '- OpenBot', '1. First numbered', '2) Second numbered']);
});

test('T22 blocker: headings, separators, image marker groups, tables', () => {
  const s = wrap('## Title\nText under title.\n----------\nView image: ([URL1])\nFollow image link: ([URL2])\nCaption: A photo\nAfter image.\n| a | b |\n| c | d |\n');
  assert.deepEqual(contents(s), ['## Title', 'Text under title.', '----------', 'View image: ([URL1])\nFollow image link: ([URL2])\nCaption: A photo', 'After image.', '| a | b |', '| c | d |']);
  assert.equal(lineKind('---'), 'separator');
  assert.equal(startRule('A long line that is hard wrapped without punctuation and', 'text', 'Continues here'), null);
  assert.equal(startRule('Short title', 'text', 'Next line'), 'new-line');
});

test('T22 blocker: multiple blank lines and leading blank lines belong to the preceding / first block', () => {
  const s = wrap('\n\nFirst.\n\n\n\nSecond.\n\n');
  const r = makeBlocks(s);
  assert.equal(r.blocks.length, 2);
  assert.equal(s.slice(r.blocks[0].start, r.blocks[0].end), '\n\nFirst.\n\n\n\n');
  assert.equal(s.slice(r.blocks[1].start, r.blocks[1].end), 'Second.\n\n');
  assert.equal(reconstruct(s, r).fileExact, true);
});

test('T22 blocker: newsletter without URL and single block; [] is one segment, [2] is out of range', () => {
  const s = wrap('Jediný odstavec bez odkazů, česky.\n');
  const r = makeBlocks(s);
  assert.equal(r.blocks.length, 1);
  const v = validateCutsStrict({ cuts: [] }, 1);
  assert.ok(v.ok);
  const ex = extractCuts(s, r, v.cuts);
  assert.deepEqual(ex.errors, []);
  assert.equal(s.slice(ex.ranges[0].start, ex.ranges[0].end).trim(), 'Jediný odstavec bez odkazů, česky.');
  assert.deepEqual(ex.links[0].directUrls, []);
  assert.equal(validateCutsStrict({ cuts: [2] }, 1).ok, false);
});

const sample = wrap('Intro line.\n\nNews one [1]\n\nNews two [URL9]\n\nFooter\n', 'Links:\n------\n[1] [URL8]\n');

test('T22 C: cuts → contiguous partition with footnote links', () => {
  const b = makeBlocks(sample);
  const v = validateCutsStrict({ cuts: [2, 3, 4] }, b.blocks.length);
  assert.ok(v.ok);
  const ex = extractCuts(sample, b, v.cuts);
  assert.deepEqual(ex.errors, []);
  assert.deepEqual(ex.ranges.map((r) => sample.slice(r.start, r.end).trim()), ['Intro line.', 'News one [1]', 'News two [URL9]', 'Footer']);
  assert.deepEqual(ex.links[1].footnoteLinks.map((l) => l.url), ['[URL8]']);
});

test('STRICT validation: unsorted, duplicate, out of range, non-integer, extra key, not an object → invalid (no normalization)', () => {
  const N = makeBlocks(sample).blocks.length; // 4
  assert.equal(N, 4);
  const bad: unknown[] = [{ cuts: [4, 2] }, { cuts: [2, 2] }, { cuts: [4, 2, 2] }, { cuts: [1] }, { cuts: [5] }, { cuts: [2.5] },
    { cuts: ['2'] }, { cuts: [-0] }, { cuts: [2], x: 1 }, {}, null, [], 'not json', { cuts: null }, { cuts: [Number.NaN] }];
  for (const o of bad) assert.equal(validateCutsStrict(o, N).ok, false, JSON.stringify(o));
  assert.deepEqual(validateCutsStrict({ cuts: [] }, N), { ok: true, cuts: [] });
  assert.deepEqual(validateCutsStrict({ cuts: [2, 4] }, N), { ok: true, cuts: [2, 4] });
});

// T22 equivalence: the ported blocker reproduces the frozen T22 control user messages byte-for-byte (local only:
// spike/ is not in Git and holds personal mail; skipped when absent).
const T22 = new URL('../../spike/t22/work/', import.meta.url);
const hasT22 = existsSync(new URL('freeze/control.json', T22)) && existsSync(new URL('frozen/', T22));
test('T22 control inputs: all frozen newsletters reconstruct and give the frozen C user message hash', { skip: !hasT22 && 'spike/t22 není k dispozici' }, () => {
  const control = JSON.parse(readFileSync(new URL('freeze/control.json', T22), 'utf8')) as { inputs: Record<string, { C: string }> };
  const files = readdirSync(new URL('frozen/', T22)).filter((f) => f.endsWith('.md'));
  assert.equal(files.length, 16);
  for (const f of files) {
    const key = f.replace(/\.md$/, '');
    const text = readFileSync(new URL(`frozen/${f}`, T22), 'utf8');
    const r = makeBlocks(text);
    assert.deepEqual(reconstruct(text, r), { bodyExact: true, fileExact: true, contiguous: true, contentInRaw: true }, key);
    const user = `Newsletter k rozdělení. Tělo je rozdělené na ${r.blocks.length} očíslovaných bloků.\n\n${blockView(text, r)}\n`;
    assert.equal(sha(user), control.inputs[key].C, key);
  }
});

// ── pipeline: §12 T22/C ──

const nlRaw = raw(2, fixture('newsletter.txt'), { subject: 'Týdenní přehled' });
const nl = tp.prepare(nlRaw, { isAuth: false });

test('T22/C: segmenter input is the T22 user message over the prepared message with local [URLk]', () => {
  const si = tp.segmenterInput(nl);
  assert.equal(si.system, tp.frozen.segmentPrompt);
  assert.match(si.user, /^Newsletter k rozdělení\. Tělo je rozdělené na 9 očíslovaných bloků\.\n\n### Technická obálka/);
  assert.match(si.user, /\n⟦3⟧\nŽluťoučký kůň úpěl ďábelské ódy 🐴\. Více na \[URL2\] \[1\]\n/);
  assert.match(si.user, /### Tabulka odkazů \(technický kontext, není součástí bloků\)\nLinks:\n------\n\[1\] \[URL5\]\n\[2\] \[URL6\]\n$/);
  assert.equal(si.blocks, 9);
  assert.equal(si.inputSha256, sha(si.user));
  assert.equal(si.configSha256, tp.versions.segConfigSha256);
  // Cache key is stable: same message, same input hash; the edition does not enter it.
  assert.equal(tp.segmenterInput(tp.prepare({ ...nlRaw, seq: 77 }, { isAuth: false })).inputSha256, si.inputSha256);
});

test('T22/C: exact body reconstruction (emoji, surrogate pairs, Links: footnotes) and correct URL mapping', () => {
  const c = tp.checkCuts(nl, { cuts: [2, 4, 6, 7, 8, 9] });
  assert.ok(c.ok, JSON.stringify(c));
  const sn = c.snippets;
  assert.deepEqual(sn.map((s) => s.k), [1, 2, 3, 4, 5, 6, 7]);
  const tail = nl.body.slice(sn.at(-1)!.end);
  assert.equal(sn.map((s) => nl.body.slice(s.start, s.end)).join('') + tail, nl.body);
  assert.match(tail, /^Links:\n------\n\[1\] \[URL5\]\n\[2\] \[URL6\]$/);
  for (const s of sn) assert.ok(nl.body.slice(s.start, s.end).isWellFormed(), `úsek ${s.k} dělí surrogate pair`);
  assert.equal(nl.body.slice(sn[2].start, sn[2].end).trim(), '## Novinka druhá\nNástroj 𝒳𝒴 pro agenty: [URL3]');

  // Editor input: message #1 has 2 links, so the newsletter's local [URLk] become global [URL(2+k)].
  const first = raw(1, 'Viz https://a.example.com/one a https://a.example.com/two');
  const msgs: EditorMessageInput[] = [
    { n: 1, raw: first, prepared: tp.prepare(first, { isAuth: false }), snippets: null, fallback: 'not_candidate' },
    { n: 2, raw: nlRaw, prepared: nl, snippets: sn, fallback: null },
  ];
  const ei = tp.editorInput({ label: 'ranní', at: Date.UTC(2026, 10, 26, 6), accounts: ['me@example.com'], unsyncedAccounts: [], messages: msgs });
  assert.match(ei.user, /## Zpráva #2 \(newsletter rozdělený na 7 úseků\)\n/);
  assert.match(ei.user, /Tělo je předáno jako 7 úseků \(#2\.1 až #2\.7\) v původním pořadí; dohromady tvoří celé tělo\./);
  assert.match(ei.user, /### #2\.2\n```text\n## Novinka první\nŽluťoučký kůň úpěl ďábelské ódy 🐴\. Více na \[URL4\] \[1\]\n```/);
  assert.match(ei.user, /### Technický kontext zprávy #2 \(tabulka odkazů, není úsekem\)\n```text\nLinks:\n------\n\[1\] \[URL7\]\n\[2\] \[URL8\]\n```/);
  const L = ei.manifest.links;
  assert.deepEqual(L.URL4, { n: 2, local: 2, href: 'https://news.example.com/a', sensitive: false });
  assert.deepEqual(L.URL7, { n: 2, local: 5, href: 'https://news.example.com/footnote-one', sensitive: false });
  assert.deepEqual(L.URL2, { n: 1, local: 2, href: 'https://a.example.com/two', sensitive: false });
  assert.equal(L.URL6.sensitive, true); // unsubscribe
  assert.equal(L.URL6.href, '');       // sensitive hrefs are not persisted
  // Snippets in the manifest refer to the prepared body; prepared[n] carries global tokens of the same length class.
  assert.deepEqual(ei.manifest.refs[1].snippets, sn);
  assert.equal(ei.prepared[2].body.replace(/\[URL(\d+)\]/g, (_a, k: string) => `[URL${Number(k) - 2}]`), nl.body);
});

test('T22/C: [] (one segment) is valid; empty / leak-failed bodies are not segmentable', () => {
  const c = tp.checkCuts(nl, { cuts: [] });
  assert.ok(c.ok);
  assert.equal(c.snippets.length, 1);
  assert.equal(tp.checkCuts({ ...nl, body: '' }, { cuts: [] }).ok, false);
  assert.equal(tp.checkCuts({ ...nl, leak: 'failed' }, { cuts: [] }).ok, false);
});

test('invalid cuts or outage → editor gets the whole body as one message, fallback recorded', () => {
  for (const out of [{ cuts: [4, 2] }, { cuts: [2, 2] }, { cuts: [1] }, { cuts: [10] }, { cuts: [2.5] }, { cuts: [2], extra: true }, 'not json', null]) {
    const c = tp.checkCuts(nl, out);
    assert.equal(c.ok, false, JSON.stringify(out));
    if (!c.ok) assert.ok(c.errors.length > 0);
  }
  const ei = tp.editorInput({ label: 'odpolední', at: Date.UTC(2026, 10, 26, 14), accounts: ['me@example.com'], unsyncedAccounts: [],
    messages: [{ n: 1, raw: nlRaw, prepared: nl, snippets: null, fallback: 'seg_invalid' }] });
  assert.ok(ei.user.includes(`\`\`\`text\n${nl.body.replace(/\[URL(\d+)\]/g, (_a, k: string) => `[URL${Number(k)}]`)}\n\`\`\``));
  assert.doesNotMatch(ei.user, /#1\.1|úsek/);
  assert.equal(ei.manifest.refs[0].fallback, 'seg_invalid');
  assert.equal(ei.manifest.refs[0].snippets, null);
});

test('stale snippets (not a contiguous cover of the prepared body) fall back to the whole body', () => {
  const p: PreparedMessage = nl;
  const r: RawMessage = nlRaw;
  const bad = [{ k: 1, start: 0, end: 10 }, { k: 2, start: 11, end: 20 }];
  const ei = tp.editorInput({ label: 'ranní', at: Date.UTC(2026, 10, 26, 6), accounts: ['me@example.com'], unsyncedAccounts: [],
    messages: [{ n: 1, raw: r, prepared: p, snippets: bad, fallback: null }] });
  assert.equal(ei.manifest.refs[0].snippets, null);
  assert.equal(ei.manifest.refs[0].fallback, 'stale');
});

// ── review O1: a "Links:" + "---" heading in the middle of a newsletter ──

const midBody = [
  'Úvod newsletteru s odkazem https://mid.example.com/intro',
  '',
  'Links:',
  '------',
  '[1] https://mid.example.com/one',
  '',
  '## Článek po tabulce',
  'Tento text je obsah, ne technický kontext: https://mid.example.com/after',
  '',
  'Další odstavec obsahu.',
].join('\n');
const midRaw = raw(5, midBody, { subject: 'Newsletter s vloženou tabulkou' });
const mid = tp.prepare(midRaw, { isAuth: false });

test('O1: content after a mid-body "Links:" table is never an unsegmented trailer', () => {
  assert.equal(mid.leak, 'ok');
  // Not segmentable: the segmenter would only see the part before the table.
  assert.throws(() => tp.segmenterInput(mid));
  const c = tp.checkCuts(mid, { cuts: [] });
  assert.equal(c.ok, false);
  // Snippets covering only the part before "Links:" (accepted by the old check) are stale: the editor gets the whole body.
  const cut = mid.body.indexOf('Links:');
  const snippets = [{ k: 1, start: 0, end: cut }];
  const ei = tp.editorInput({ label: 'ranní', at: Date.UTC(2026, 10, 26, 6), accounts: ['me@example.com'], unsyncedAccounts: [],
    messages: [{ n: 1, raw: midRaw, prepared: mid, snippets, fallback: null }] });
  assert.equal(ei.manifest.refs[0].snippets, null);
  assert.equal(ei.manifest.refs[0].fallback, 'stale');
  assert.doesNotMatch(ei.user, /Technický kontext/);
  assert.match(ei.user, /## Článek po tabulce/);
});

test('O1: a trailing link table followed only by [n] lines and blank lines is still a technical tail', () => {
  const body = `${fixture('newsletter.txt').trimEnd()}\n\n`;
  const p = tp.prepare(raw(6, body, { subject: 'Týdenní přehled' }), { isAuth: false });
  const c = tp.checkCuts(p, { cuts: [2] });
  assert.ok(c.ok, JSON.stringify(c));
  assert.match(p.body.slice(c.snippets.at(-1)!.end), /^Links:\n------\n\[1\] \[URL5\]\n\[2\] \[URL6\]$/);
});
