import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeText, prepareAiText } from '../src/mask.js';
import { buildRequest } from '../src/jev.js';

const n = normalizeText;

test('line endings: CRLF and lone CR become LF', () => {
  assert.equal(n('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  assert.equal(n('a\r\n\r\n\r\nb'), 'a\n\nb');
});

test('long whitespace sequences: blank lines of spaces, tabs and NBSP collapse to one empty line', () => {
  const text = `Ahoj\n${' '.repeat(200)}\n\t\t\t\n   \n\n\n\nSvěte`;
  assert.equal(n(text), 'Ahoj\n\nSvěte');
});

test('trailing whitespace is removed, leading whitespace of plain prose too', () => {
  assert.equal(n('   Dobrý den,   \n      posíláme fakturu.\t '), 'Dobrý den,\nposíláme fakturu.');
});

test('the whole text is trimmed', () => {
  assert.equal(n('\n\n   \n  Text  \n\n \n'), 'Text');
  assert.equal(n(''), '');
  assert.equal(n(' \n\t\n '), '');
});

test('empty multi-level quotes are removed, paragraph breaks inside a quote stay single', () => {
  const text = 'Odpověď\n\n> Původní věta.\n>\n> > \n>>>\n  > >  >  \n> Druhý odstavec.';
  assert.equal(n(text), 'Odpověď\n\n> Původní věta.\n\n> Druhý odstavec.');
});

test('non-empty quotes keep their markers and nesting', () => {
  const text = '> První úroveň\n>> Druhá úroveň\n> > Také druhá\n>>> Třetí';
  assert.equal(n(text), text);
});

test('list structure keeps markers and nesting indentation, including continuations', () => {
  const text = [
    'Seznam:',
    ' * první',
    '   * vnořená položka',
    '     pokračování vnořené položky',
    '1. číslovaná',
    '   2) podbod',
    '\t- tabulátorem odsazená',
  ].join('\n');
  assert.equal(n(text), text);
});

test('tables: pipe rows and column-aligned rows keep their spacing', () => {
  const text = [
    '| Položka | Cena |',
    '|---------|-----:|',
    '| Káva    |  45 Kč |',
    '  Produkt        Ks     Cena',
    '  Káva            2     90 Kč',
    'a\tb\tc',
  ].join('\n');
  assert.equal(n(text), text);
});

test('interior whitespace runs are never collapsed', () => {
  assert.equal(n('Částka:      1 500 Kč'), 'Částka:      1 500 Kč');
});

test('a line of only invisible preheader padding is treated as blank', () => {
  const pad = ' ͏ ‌­ ͏ '.repeat(30);
  assert.equal(n(`Novinky\n${pad}\n\nObsah`), 'Novinky\n\nObsah');
});

test('invisible characters inside content are kept (ZWJ emoji, ZWNJ)', () => {
  const family = 'Rodina 👨‍👩‍👧 a‌b';
  assert.equal(n(family), family);
});

test('escaped representations are not control characters', () => {
  const BS = String.fromCharCode(92);
  const text = `Cesta ${BS}${BS}server${BS}loga${BS}n${BS}r a JSON "a${BS}nb${BS}r${BS}n"   `;
  assert.equal(n(text), text.trimEnd());
  assert.equal(n(`${BS}n${BS}n${BS}n`), `${BS}n${BS}n${BS}n`);
});

test('subject on one line is only trimmed', () => {
  assert.equal(n('  Re: Faktura   2024-0012  '), 'Re: Faktura   2024-0012');
});

const SAMPLES = [
  'a\r\n\r\n\r\n> \r\n>>\r\n   b  \r\n',
  ' * x\n   y\n\n\n   z\n|a|b|\n  c   d\n>\n> e\n\t\n',
  ` \n ͏ \n- a\n  b\n\n  \n  c\n`,
  '> > \n> text\n>\n>\n> more\n\n\n',
  '\r\r\r x \r\n',
];

test('idempotence: normalizing twice equals normalizing once', () => {
  for (const s of SAMPLES) assert.equal(n(n(s)), n(s), JSON.stringify(s));
});

test('no visible content is lost apart from bare quote markers', () => {
  const visible = (s) => s.replace(/[\s͏​-‍⁠﻿­>]/g, '');
  for (const s of SAMPLES) assert.equal(visible(n(s)), visible(s));
});

test('prepareAiText masks URLs first and normalizes afterwards; an extra redaction runs in between', () => {
  assert.equal(prepareAiText('  Viz https://example.com/x  \r\n\r\n\r\n>\r\nKonec '), 'Viz [URL]\n\nKonec');
  const seen = [];
  const out = prepareAiText('kód 123456 \n\n\n na https://a.cz', (s) => { seen.push(s); return s.replace('123456', '[KÓD]'); });
  assert.deepEqual(seen, ['kód 123456 \n\n\n na [URL]']);
  assert.equal(out, 'kód [KÓD]\n\nna [URL]');
  assert.equal(prepareAiText(undefined), '');
});

test('Jev request carries the masked and normalized subject and body', () => {
  const r = buildRequest({ subject: '  Akce na www.b.com  ', body: 'Dobrý den,\r\n\r\n\r\n> \r\n>>\r\n   viz https://a.cz/x   \r\n' });
  assert.deepEqual(r.state, { subject: 'Akce na [URL]', body: 'Dobrý den,\n\nviz [URL]' });
});
