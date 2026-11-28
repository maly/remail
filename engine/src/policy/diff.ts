// Line diff of two versions of a policy document (V0.2 "Kalibrace redakce", návrh §5): the analyst sees what changed
// between the version an edition was built with and the active one. Plain LCS over lines; the documents are small
// (tens to a few hundred lines). Above MAX_CELLS the whole text is reported as replaced (never a slow diff).

export type DiffOp = ' ' | '-' | '+';
export interface DiffLine { op: DiffOp; line: string }

const MAX_CELLS = 4_000_000;

export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a.split('\n');
  const y = b.split('\n');
  const n = x.length;
  const m = y.length;
  if (n * m > MAX_CELLS) return [...x.map((line) => ({ op: '-' as const, line })), ...y.map((line) => ({ op: '+' as const, line }))];
  // lcs[i][j] = length of the LCS of x[i..] and y[j..]
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ op: ' ', line: x[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ op: '-', line: x[i++] });
    } else {
      out.push({ op: '+', line: y[j++] });
    }
  }
  while (i < n) out.push({ op: '-', line: x[i++] });
  while (j < m) out.push({ op: '+', line: y[j++] });
  return out;
}

// Unified-style text of the changes with `context` unchanged lines around them; '' when the texts are equal.
export function diffText(a: string, b: string, context = 2): string {
  const d = lineDiff(a, b);
  if (!d.some((l) => l.op !== ' ')) return '';
  const keep = new Array<boolean>(d.length).fill(false);
  d.forEach((l, k) => {
    if (l.op === ' ') return;
    for (let q = Math.max(0, k - context); q <= Math.min(d.length - 1, k + context); q++) keep[q] = true;
  });
  const out: string[] = [];
  let gap = false;
  d.forEach((l, k) => {
    if (!keep[k]) {
      gap = true;
      return;
    }
    if (gap) out.push('…');
    gap = false;
    out.push(`${l.op} ${l.line}`);
  });
  return out.join('\n');
}
