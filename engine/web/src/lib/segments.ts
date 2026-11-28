import type { TextSeg } from '../../../src/types.ts';

/** Length of a segment in the source text: text as is, a link as its token `[URLn]`.
 * Assumption shared with WP5/WP6: `SourceDetailDto.range` is a UTF-16 half-open range over prepared.json's body,
 * in which every link segment stands for its global token `[ref]`. */
export function segLength(s: TextSeg): number {
  return s.t === 'text' ? s.v.length : s.ref.length + 2;
}

export type MarkedSeg = { seg: TextSeg; marked: boolean };

/** Splits segments so that the part inside `range` is marked (the snippet `#n.k` in the source panel). */
export function splitByRange(segs: TextSeg[], range: { start: number; end: number } | null): MarkedSeg[] {
  if (!range || range.end <= range.start) return segs.map((seg) => ({ seg, marked: false }));
  const out: MarkedSeg[] = [];
  let pos = 0;
  for (const seg of segs) {
    const len = segLength(seg);
    const a = pos, b = pos + len;
    pos = b;
    if (b <= range.start || a >= range.end) { out.push({ seg, marked: false }); continue; }
    if (seg.t === 'link') { out.push({ seg, marked: true }); continue; }
    const s = Math.max(range.start, a) - a, e = Math.min(range.end, b) - a;
    if (s > 0) out.push({ seg: { t: 'text', v: seg.v.slice(0, s) }, marked: false });
    out.push({ seg: { t: 'text', v: seg.v.slice(s, e) }, marked: true });
    if (e < len) out.push({ seg: { t: 'text', v: seg.v.slice(e) }, marked: false });
  }
  return out;
}

export function segsToPlain(segs: TextSeg[]): string {
  return segs.map((s) => (s.t === 'text' ? s.v : s.label)).join('');
}
