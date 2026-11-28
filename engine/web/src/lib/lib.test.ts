import { describe, expect, it } from 'vitest';
import { safeHref, safeGmailHref } from './safe';
import { splitByRange } from './segments';
import { editionHeadline, plural, pragueLocalToUtc, fromPragueInput } from './format';
import { parseServerEvent } from '../api';

describe('safeHref', () => {
  it('allows only http(s) without credentials or control characters', () => {
    expect(safeHref('https://example.org/a?b=1')).toBe('https://example.org/a?b=1');
    expect(safeHref('http://example.org')).toBe('http://example.org/');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:x', 'data:text/html,x', 'mailto:a@b.c',
      '/relative', 'https://user:pass@example.org', 'https://exa\nmple.org', 'vbscript:x', '', null, 42]) {
      expect(safeHref(bad)).toBeNull();
    }
  });
  it('gmail links only to mail.google.com', () => {
    expect(safeGmailHref('https://mail.google.com/mail/?authuser=a#all/1')).not.toBeNull();
    expect(safeGmailHref('https://evil.example/mail.google.com/')).toBeNull();
  });
});

describe('splitByRange', () => {
  it('marks the snippet across text and link segments (link counts as its [ref] token)', () => {
    const segs = [{ t: 'text' as const, v: 'abc ' }, { t: 'link' as const, ref: 'URL2', label: '', href: null }, { t: 'text' as const, v: ' xyz' }];
    // "abc [URL2] xyz": range 2..12 → "c " + link + " x"
    const out = splitByRange(segs, { start: 2, end: 12 });
    expect(out.filter((p) => p.marked).map((p) => (p.seg.t === 'text' ? p.seg.v : `[${p.seg.ref}]`)).join('')).toBe('c [URL2] x');
    expect(out.filter((p) => !p.marked).map((p) => (p.seg.t === 'text' ? p.seg.v : '')).join('')).toBe('abyz');
  });
  it('without range nothing is marked', () => {
    expect(splitByRange([{ t: 'text', v: 'a' }], null)).toEqual([{ seg: { t: 'text', v: 'a' }, marked: false }]);
  });
});

describe('Prague time', () => {
  it('converts wall clock to UTC across both DST periods', () => {
    expect(new Date(pragueLocalToUtc(2026, 11, 19, 7, 0)).toISOString()).toBe('2026-11-19T06:00:00.000Z');
    expect(new Date(pragueLocalToUtc(2026, 7, 1, 7, 0)).toISOString()).toBe('2026-07-01T05:00:00.000Z');
    expect(fromPragueInput('2026-03-29T07:00')).toBe(Date.UTC(2026, 2, 29, 5, 0));
  });
  it('headline matches the K3/4 form', () => {
    expect(editionHeadline(Date.UTC(2026, 10, 17, 6), 'ranní')).toBe('Úterý 17. listopadu\u00a0· ranní vydání');
  });
  it('Czech plurals', () => {
    expect(plural(1, 'zpráva', 'zprávy', 'zpráv')).toBe('1 zpráva');
    expect(plural(3, 'zpráva', 'zprávy', 'zpráv')).toBe('3 zprávy');
    expect(plural(5, 'zpráva', 'zprávy', 'zpráv')).toBe('5 zpráv');
  });
});

describe('parseServerEvent', () => {
  it('accepts named and unnamed frames, rejects unknown types', () => {
    expect(parseServerEvent('edition_published', '{"id":3,"publishedAt":1}')).toEqual({ type: 'edition_published', data: { id: 3, publishedAt: 1 } });
    expect(parseServerEvent(null, '{"type":"editions_expired","data":{"ids":[1]}}')).toEqual({ type: 'editions_expired', data: { ids: [1] } });
    expect(parseServerEvent('evil', '{}')).toBeNull();
    expect(parseServerEvent(null, 'not json')).toBeNull();
  });
});
