import test from 'node:test';
import assert from 'node:assert/strict';
import { createValidator } from '../src/edition/validate.ts';
import { loadFrozen } from '../src/text/pipeline.ts';
import type { InputManifest, OutputItem } from '../src/types.ts';

// Strict validation of editor output v2 (architecture §10.5) against a hand-made manifest:
// #1 plain (URL1, URL2), #2 segmented into 3 snippets (URL3), #3 plain without links.

const manifest: InputManifest = {
  formatVersion: 1, prepVersion: 1, promptSha256: 'p', schemaSha256: 's', profileSha256: 'f', segConfigSha256: 'c',
  refs: [
    { n: 1, seq: 11, account: 'a', gmailId: 'g1', internalDate: 1, from: 'x', subject: 'y', contentStatus: 'ok', snippets: null, fallback: 'not_candidate' },
    { n: 2, seq: 12, account: 'a', gmailId: 'g2', internalDate: 2, from: 'x', subject: 'y', contentStatus: 'ok',
      snippets: [{ k: 1, start: 0, end: 5 }, { k: 2, start: 5, end: 9 }, { k: 3, start: 9, end: 12 }], fallback: null },
    { n: 3, seq: 13, account: 'b', gmailId: 'g3', internalDate: 3, from: 'x', subject: 'y', contentStatus: 'ok', snippets: null, fallback: 'jev_missing' },
  ],
  links: {
    URL1: { n: 1, local: 1, href: 'https://example.com/1', sensitive: false },
    URL2: { n: 1, local: 2, href: '', sensitive: true },
    URL3: { n: 2, local: 1, href: 'https://example.com/3', sensitive: false },
  },
};

const validate = createValidator(loadFrozen().editorSchema);
const it = (sources: string[], o: Partial<OutputItem> = {}): OutputItem =>
  ({ title: 'Titulek', summary: 'Shrnutí', detail: '', sources, links: [], ...o });
const out = (items: OutputItem[], key = 'dalsi') => ({ rubriky: { stalo_se: [], potrebuje: [], zajimave: [], dalsi: [], [key]: items } });

test('valid output: many-to-one and one-to-many, links of cited messages, snippets', () => {
  const r = validate(out([
    it(['#1'], { summary: 'Viz [URL1]', links: [{ label: 'Odkaz', ref: '[URL2]' }] }),
    it(['#1', '#2.2', '#2.3'], { detail: 'Podrobnosti [URL3]' }),
  ]), manifest, 'stop');
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.diagnostics?.uncitedMessages, ['#3']);
  assert.deepEqual(r.diagnostics?.uncitedSnippets, ['#2.1']);
  assert.equal(r.diagnostics?.sections.dalsi, 2);
  assert.equal(r.diagnostics?.citedMessages, 2);
});

test('whole-message citation covers its snippets in the diagnostics; end_turn is a valid stop', () => {
  const r = validate(out([it(['#2']), it(['#1', '#3'])]), manifest, 'end_turn');
  assert.equal(r.ok, true);
  assert.deepEqual(r.diagnostics?.uncitedSnippets, []);
  assert.deepEqual(r.diagnostics?.uncitedMessages, []);
});

const bad: Array<[string, unknown, RegExp]> = [
  ['unknown message', out([it(['#99'])]), /#99 not in snapshot/],
  ['snippet of a plain message', out([it(['#3.1'])]), /#3 is not segmented/],
  ['snippet out of range', out([it(['#2.7'])]), /#2\.7 outside 1\.\.3/],
  ['duplicate source', out([it(['#1', '#1'])]), /duplicate #1/],
  ['foreign link in links', out([it(['#3'], { links: [{ label: 'x', ref: '[URL1]' }] })]), /\[URL1\] belongs to #1/],
  ['foreign link in text', out([it(['#2.1'], { summary: 'viz [URL1]' })]), /summary \[URL1\] belongs to #1/],
  ['unknown link', out([it(['#1'], { detail: 'viz [URL999]' })]), /unknown \[URL999\]/],
  ['malformed token', out([it(['#1'], { title: 'X [URL0]' })]), /malformed \[URL0\]/],
  ['empty title', out([it(['#1'], { title: ' ' })]), /title empty/],
  ['empty summary', out([it(['#1'], { summary: '' })]), /summary empty/],
  ['no sources', out([it([])]), /schema/],
  ['bad source pattern', out([it(['1'])]), /schema/],
  ['missing section', { rubriky: { stalo_se: [], potrebuje: [], zajimave: [] } }, /schema/],
  // The name of an unknown property comes from the model (can quote mail) and is never echoed (review C5).
  ['extra section', { rubriky: { stalo_se: [], potrebuje: [], zajimave: [], dalsi: [], jine: [] } }, /^schema \/rubriky additionalProperties$/],
  ['extra item field', out([{ ...it(['#1']), score: 1 } as OutputItem]), /^schema \/rubriky\/dalsi\/0 additionalProperties$/],
  ['not an object', 'text', /schema|not JSON/],
];

for (const [name, value, re] of bad) {
  test(`invalid output: ${name}`, () => {
    const r = validate(value, manifest, 'stop');
    assert.equal(r.ok, false);
    assert.equal((r as { reason: string }).reason, 'invalid_output');
    assert.match(r.errors.join(' | '), re);
  });
}

test('stop reason other than stop/end_turn → truncated', () => {
  for (const s of ['length', null, 'content_filter']) {
    const r = validate(out([it(['#1'])]), manifest, s);
    assert.equal(r.ok, false);
    assert.equal((r as { reason: string }).reason, 'truncated');
  }
});

test('validation never changes the output', () => {
  const o = out([it(['#1'], { summary: 'Viz [URL1]' })]);
  const before = JSON.stringify(o);
  validate(o, manifest, 'stop');
  assert.equal(JSON.stringify(o), before);
});
