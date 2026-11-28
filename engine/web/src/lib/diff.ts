// Own LCS diff (V0.2 "Kalibrace redakce"): word level for proposals, line level for document versions. Pure functions;
// rendering is done by components as React text only. A size guard keeps the DP table bounded: above the limit the
// changed middle part (after the common prefix and suffix) is reported as wholly deleted and wholly inserted.

export type DiffOpKind = 'eq' | 'del' | 'ins';
export interface DiffOp { op: DiffOpKind; text: string }

/** Upper bound of the LCS table (cells = tokens of a × tokens of b, after trimming the common prefix and suffix). */
export const MAX_CELLS = 2_000_000;

/** Words, runs of whitespace and single punctuation marks; joining the tokens gives back the input exactly. */
export function wordTokens(s: string): string[] {
  return s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
}

/** Lines including their terminating "\n" (the last line may have none); joining gives back the input exactly. */
export function lineTokens(s: string): string[] {
  return s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Token diff; consecutive tokens of the same kind are NOT merged (see `mergeOps`). `fallback` = the size guard was hit. */
export function diffTokens(a: readonly string[], b: readonly string[], maxCells = MAX_CELLS): { ops: DiffOp[]; fallback: boolean } {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const head: DiffOp[] = a.slice(0, pre).map((text) => ({ op: 'eq', text }));
  const tail: DiffOp[] = a.slice(a.length - suf).map((text) => ({ op: 'eq', text }));
  const x = a.slice(pre, a.length - suf);
  const y = b.slice(pre, b.length - suf);
  const n = x.length;
  const m = y.length;
  if (n === 0 || m === 0 || n * m > maxCells) {
    const fallback = n > 0 && m > 0;
    const mid: DiffOp[] = [...x.map((text) => ({ op: 'del' as const, text })), ...y.map((text) => ({ op: 'ins' as const, text }))];
    return { ops: [...head, ...mid, ...tail], fallback };
  }
  // L[i][j] = LCS length of x[i..] and y[j..], flattened row-major with width m + 1.
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * w + j] = x[i] === y[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    }
  }
  const mid: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { mid.push({ op: 'eq', text: x[i] }); i++; j++; }
    else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) { mid.push({ op: 'del', text: x[i] }); i++; }
    else { mid.push({ op: 'ins', text: y[j] }); j++; }
  }
  while (i < n) mid.push({ op: 'del', text: x[i++] });
  while (j < m) mid.push({ op: 'ins', text: y[j++] });
  return { ops: [...head, ...mid, ...tail], fallback: false };
}

/** Joins neighbouring operations of the same kind. */
export function mergeOps(ops: readonly DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  for (const o of ops) {
    const last = out[out.length - 1];
    if (last && last.op === o.op) last.text += o.text;
    else out.push({ ...o });
  }
  return out;
}

/** Word diff of a proposal: equal runs of only whitespace / punctuation between two changes are absorbed, so a change
 * reads as one phrase instead of fragments glued by a comma or a space. */
export function wordDiff(a: string, b: string, maxCells = MAX_CELLS): { ops: DiffOp[]; fallback: boolean } {
  const r = diffTokens(wordTokens(a), wordTokens(b), maxCells);
  const merged = mergeOps(r.ops);
  // "del , ins del" → move the whitespace / punctuation equal run into both sides so the change stays one block.
  const out: DiffOp[] = [];
  for (let k = 0; k < merged.length; k++) {
    const o = merged[k];
    const prev = out[out.length - 1];
    const next = merged[k + 1];
    if (o.op === 'eq' && /^[\s\p{P}]+$/u.test(o.text) && prev && prev.op !== 'eq' && next && next.op !== 'eq') {
      out.push({ op: 'del', text: o.text }, { op: 'ins', text: o.text });
      continue;
    }
    out.push(o);
  }
  // Regroup: within each run of changes all deletions first, then all insertions.
  const grouped: DiffOp[] = [];
  let del = '';
  let ins = '';
  const flush = () => {
    if (del) grouped.push({ op: 'del', text: del });
    if (ins) grouped.push({ op: 'ins', text: ins });
    del = ''; ins = '';
  };
  for (const o of out) {
    if (o.op === 'del') del += o.text;
    else if (o.op === 'ins') ins += o.text;
    else { flush(); grouped.push(o); }
  }
  flush();
  return { ops: mergeOps(grouped), fallback: r.fallback };
}

export interface LineOp { op: DiffOpKind; line: string; oldNo: number | null; newNo: number | null }

/** Line diff of two document versions; one entry per line (without its "\n"), with line numbers of both sides. */
export function lineDiff(a: string, b: string, maxCells = MAX_CELLS): { lines: LineOp[]; fallback: boolean } {
  const r = diffTokens(lineTokens(a), lineTokens(b), maxCells);
  let o = 0;
  let n = 0;
  const lines = r.ops.map((x): LineOp => {
    const line = x.text.endsWith('\n') ? x.text.slice(0, -1) : x.text;
    if (x.op === 'eq') return { op: 'eq', line, oldNo: ++o, newNo: ++n };
    if (x.op === 'del') return { op: 'del', line, oldNo: ++o, newNo: null };
    return { op: 'ins', line, oldNo: null, newNo: ++n };
  });
  return { lines, fallback: r.fallback };
}

export type LineHunk = { kind: 'lines'; lines: LineOp[] } | { kind: 'skip'; count: number };

/** Keeps `context` unchanged lines around every change and folds the rest into "skip" entries. */
export function foldLines(lines: readonly LineOp[], context = 3): LineHunk[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, k) => {
    if (l.op === 'eq') return;
    for (let d = Math.max(0, k - context); d <= Math.min(lines.length - 1, k + context); d++) keep[d] = true;
  });
  const out: LineHunk[] = [];
  for (let k = 0; k < lines.length; k++) {
    const last = out[out.length - 1];
    if (keep[k]) {
      if (last?.kind === 'lines') last.lines.push(lines[k]);
      else out.push({ kind: 'lines', lines: [lines[k]] });
    } else if (last?.kind === 'skip') last.count++;
    else out.push({ kind: 'skip', count: 1 });
  }
  return out;
}
