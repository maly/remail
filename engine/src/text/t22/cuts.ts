// Provenance: spike/t22/scripts/extract-t22.mjs sha256 3a5c6038847a7f169d1a02e55f4b7686266cc3f4a3c3dc3232bf5917c72f10b3
//             (validateCuts, core of extractC, linksOf)
// changes: STRICT validation (architecture §8.2, decision 4 / D7): unsorted or duplicate cuts are INVALID instead of
//          being normalized; -0 and non-safe integers are rejected. extractC works on a text instead of reading
//          frozenPath, returns code-unit ranges into the text (no snippet ids, labels, accounting, residue or
//          fallback object – evaluation-only); variants A/B and the T21 import are dropped. The partition checks (no
//          overlap, no gap, byte reconstruction of the body) are unchanged.
import { directUrls, footnoteRefs, linkTable, toLines } from './frame.ts';
import type { Block, BlockSet } from './blocks.ts';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export type StrictCuts = { ok: true; cuts: number[] } | { ok: false; errors: string[] };

// Meaning of `cuts`: numbers of blocks before which a new segment starts. Block 1 is implicit. Valid: integers
// 2..N, strictly increasing (hence unique), no other key. [] = one segment over the whole body.
export function validateCutsStrict(output: unknown, N: number): StrictCuts {
  const errors: string[] = [];
  if (!isObj(output)) return { ok: false, errors: ['výstup není objekt'] };
  const extra = Object.keys(output).filter((k) => k !== 'cuts');
  if (extra.length) errors.push(`nadbytečné klíče: ${extra.join(', ')}`);
  const raw = output.cuts;
  if (!Array.isArray(raw)) { errors.push('cuts není pole'); return { ok: false, errors }; }
  for (const c of raw) {
    if (typeof c !== 'number' || !Number.isSafeInteger(c) || Object.is(c, -0)) errors.push(`řez ${JSON.stringify(c)} není celé číslo`);
    else if (c < 2 || c > N) errors.push(`řez ${c} mimo rozsah 2–${N}`);
  }
  for (let i = 1; i < raw.length; i++) {
    if (typeof raw[i] === 'number' && typeof raw[i - 1] === 'number') {
      if (raw[i] === raw[i - 1]) errors.push(`duplicitní řez ${raw[i]}`);
      else if (raw[i] < raw[i - 1]) errors.push(`řezy nejsou vzestupně (${raw[i - 1]}, ${raw[i]})`);
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, cuts: raw.slice() as number[] };
}

export interface CutRange { start: number; end: number; fromBlock: number; toBlock: number }
export interface SegmentLinks { directUrls: string[]; footnoteLinks: Array<{ ref: string; url: string; tableLine: number }>;
  unresolvedLinks: Array<{ ref: string; reason: string }> }
export interface ExtractResult { ranges: CutRange[]; links: SegmentLinks[]; errors: string[] }

// Snippet links (diagnostics): direct [URLn] and footnotes [n] resolved through the "Links:" table.
function linksOf(part: string, lt: ReturnType<typeof linkTable>, srcUrls: Set<string>, errors: string[], where: string): SegmentLinks {
  const footnoteLinks: SegmentLinks['footnoteLinks'] = [], unresolvedLinks: SegmentLinks['unresolvedLinks'] = [];
  for (const n of [...new Set(lt ? footnoteRefs(part) : [])]) {
    const e = lt!.entries.get(n);
    if (!e) unresolvedLinks.push({ ref: `[${n}]`, reason: 'v tabulce Links chybí' });
    else if (e.length !== 1 || e[0].urls.length !== 1) unresolvedLinks.push({ ref: `[${n}]`, reason: 'nejednoznačná položka tabulky' });
    else footnoteLinks.push({ ref: `[${n}]`, url: e[0].urls[0], tableLine: e[0].line });
  }
  const direct = directUrls(part);
  for (const u of [...direct, ...footnoteLinks.map((l) => l.url)]) if (!srcUrls.has(u)) errors.push(`${where}: ${u} není ve zdroji`);
  return { directUrls: direct, footnoteLinks, unresolvedLinks };
}

// Deterministic extraction (extractC core): segment i = blocks [start_i, start_{i+1} − 1]; ranges are code-unit offsets
// into `text`. Verifies the partition: no overlap, no gap, concatenation === body.
export function extractCuts(text: string, { body, blocks }: BlockSet, cuts: number[]): ExtractResult {
  const N = blocks.length;
  const errors: string[] = [];
  const owner = new Int32Array(text.length);
  const ranges: CutRange[] = [];
  const links: SegmentLinks[] = [];
  const starts = [1, ...cuts];
  const lt = linkTable(toLines(text));
  const srcUrls = new Set(directUrls(text));
  starts.forEach((s, i) => {
    const e = (starts[i + 1] ?? N + 1) - 1;
    const first: Block = blocks[s - 1], last: Block = blocks[e - 1];
    const range = { start: first.start, end: last.end, fromBlock: s, toBlock: e };
    for (let c = range.start; c < range.end; c++) { if (owner[c]) { errors.push(`segment ${i + 1}: překryv`); break; } owner[c] = i + 1; }
    ranges.push(range);
    links.push(linksOf(text.slice(range.start, range.end).trim(), lt, srcUrls, errors, `s${i + 1}`));
  });
  for (let c = body.start; c < body.end; c++) if (!owner[c]) { errors.push(`mezera v pokrytí těla na offsetu ${c}`); break; }
  const rebuilt = ranges.map((r) => text.slice(r.start, r.end)).join('');
  if (rebuilt !== text.slice(body.start, body.end)) errors.push('rekonstrukce těla ze segmentů selhala');
  return { ranges, links, errors: [...new Set(errors)] };
}
