import { describe, expect, it } from 'vitest';
import { diffTokens, foldLines, lineDiff, lineTokens, mergeOps, wordDiff, wordTokens, type DiffOp } from './diff';

const side = (ops: DiffOp[], which: 'old' | 'new') => ops.filter((o) => o.op === 'eq' || o.op === (which === 'old' ? 'del' : 'ins')).map((o) => o.text).join('');

describe('tokenizers', () => {
  it('words, whitespace and punctuation join back to the input exactly', () => {
    const s = 'Termín (datum, hodina) uveď  už ve shrnutí;\nne až v detailu.';
    expect(wordTokens(s).join('')).toBe(s);
    expect(wordTokens('akce, které')).toEqual(['akce', ',', ' ', 'které']);
    expect(wordTokens('')).toEqual([]);
  });
  it('lines keep their terminators; the last line may have none', () => {
    expect(lineTokens('a\nb\n')).toEqual(['a\n', 'b\n']);
    expect(lineTokens('a\n\nb')).toEqual(['a\n', '\n', 'b']);
    expect(lineTokens('')).toEqual([]);
  });
});

describe('diffTokens (LCS)', () => {
  it('finds the longest common subsequence and both sides reconstruct', () => {
    const { ops, fallback } = diffTokens(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'd', 'e']);
    expect(fallback).toBe(false);
    expect(ops).toEqual([
      { op: 'eq', text: 'a' }, { op: 'del', text: 'b' }, { op: 'ins', text: 'x' }, { op: 'eq', text: 'c' }, { op: 'eq', text: 'd' }, { op: 'ins', text: 'e' },
    ]);
  });
  it('identical and empty inputs', () => {
    expect(diffTokens(['a'], ['a']).ops).toEqual([{ op: 'eq', text: 'a' }]);
    expect(diffTokens([], ['a']).ops).toEqual([{ op: 'ins', text: 'a' }]);
    expect(diffTokens(['a'], []).ops).toEqual([{ op: 'del', text: 'a' }]);
    expect(diffTokens([], []).ops).toEqual([]);
  });
  it('above the size limit the changed middle falls back to wholly deleted + wholly inserted (common ends kept)', () => {
    const a = ['s', ...Array.from({ length: 50 }, (_, i) => `a${i}`), 'e'];
    const b = ['s', ...Array.from({ length: 50 }, (_, i) => `b${i}`), 'e'];
    const { ops, fallback } = diffTokens(a, b, 100);
    expect(fallback).toBe(true);
    const merged = mergeOps(ops);
    expect(merged.map((o) => o.op)).toEqual(['eq', 'del', 'ins', 'eq']);
    expect(side(ops, 'old')).toBe(a.join(''));
    expect(side(ops, 'new')).toBe(b.join(''));
  });
});

describe('wordDiff', () => {
  it('marks only the changed words; both sides reconstruct exactly', () => {
    const a = '- Newslettery rozděl na jednotlivá sdělení a vyber jen ta relevantní.';
    const b = '- Newslettery rozděl na jednotlivá sdělení a vyber jen ta relevantní; akce s termínem nevynechávej.';
    const { ops } = wordDiff(a, b);
    expect(side(ops, 'old')).toBe(a);
    expect(side(ops, 'new')).toBe(b);
    expect(ops.filter((o) => o.op === 'del').map((o) => o.text)).toEqual([]);
    expect(ops.filter((o) => o.op === 'ins').map((o) => o.text)).toEqual(['; akce s termínem nevynechávej']);
  });
  it('a change separated only by a space reads as one replaced phrase', () => {
    const { ops } = wordDiff('vyber jen ta relevantní', 'vyber všechna důležitá');
    expect(ops).toEqual([{ op: 'eq', text: 'vyber ' }, { op: 'del', text: 'jen ta relevantní' }, { op: 'ins', text: 'všechna důležitá' }]);
  });
  it('punctuation between two changes is absorbed into one replaced phrase', () => {
    const a = 'zařaď dál, pokud vůbec.';
    const b = 'vynech, kterou řeší.';
    const { ops } = wordDiff(a, b);
    expect(ops.filter((o) => o.op !== 'eq')).toHaveLength(2);
    expect(side(ops, 'old')).toBe(a);
    expect(side(ops, 'new')).toBe(b);
  });
  it('multi-line passages keep their line breaks', () => {
    const a = '- A.\n- Reklamu zařaď dál.';
    const b = '- A.\n- Reklamu vynech.';
    const { ops } = wordDiff(a, b);
    expect(side(ops, 'old')).toBe(a);
    expect(side(ops, 'new')).toBe(b);
    expect(ops[0]).toEqual({ op: 'eq', text: '- A.\n- Reklamu ' });
  });
});

describe('lineDiff and folding', () => {
  it('numbers lines on both sides', () => {
    const { lines } = lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(lines).toEqual([
      { op: 'eq', line: 'a', oldNo: 1, newNo: 1 },
      { op: 'del', line: 'b', oldNo: 2, newNo: null },
      { op: 'ins', line: 'B', oldNo: null, newNo: 2 },
      { op: 'eq', line: 'c', oldNo: 3, newNo: 3 },
      { op: 'ins', line: 'd', oldNo: null, newNo: 4 },
    ]);
  });
  it('folds unchanged lines outside the context', () => {
    const before = Array.from({ length: 20 }, (_, i) => `r${i}`).join('\n');
    const after = before.replace('r10', 'R10');
    const hunks = foldLines(lineDiff(before, after).lines, 2);
    expect(hunks.map((h) => (h.kind === 'skip' ? `skip${h.count}` : h.lines.length))).toEqual(['skip8', 6, 'skip7']);
  });
  it('identical documents have no changes', () => {
    expect(lineDiff('x\ny', 'x\ny').lines.every((l) => l.op === 'eq')).toBe(true);
  });
});
