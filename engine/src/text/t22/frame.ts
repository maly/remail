// Provenance: spike/t21/scripts/frame-t21.mjs sha256 1dcd82c55b3743b8cbe440d4d7d17c3f77da4ddf49fdf216440d32433c7cc7fc
//             (toLines, linkTable, footnoteRefs, directUrls)
//             spike/t22/scripts/frame-t22.mjs sha256 6771e41fedbc4a1a9b0e8f65b44c929766a4d40556ef23021d54d99b89e2bf05
//             (lineStarts, envelope, bodyPart)
// changes: TypeScript types; file I/O (loadLines) and the evaluation-only helpers (numbered, technicalContext,
//          emptyGrid, pieces, sliceCp) dropped; error messages unchanged. Logic is otherwise identical.
//
// T22 §3: technical envelope of a rendered message (header, fence, footnote link table) and the body between.
// Offsets are UTF-16 code-unit offsets into the rendered text (JavaScript string indices), end exclusive.

// Lines are numbered from 1, empty lines included. A trailing newline does not create an extra line.
export function toLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length && lines.at(-1) === '') lines.pop();
  return lines;
}

export interface LinkTableEntry { urls: string[]; line: number; raw: string }
export interface LinkTable { from: number; to: number; entries: Map<string, LinkTableEntry[]> }

// TLDR-style footnotes ("Links:" + "---" + "[n] [URLk]" lines). Returns 1-based line range or null.
export function linkTable(lines: string[]): LinkTable | null {
  const i = lines.findIndex((l, k) => /^Links:\s*$/.test(l) && /^-{3,}\s*$/.test(lines[k + 1] ?? ''));
  if (i < 0) return null;
  const entries = new Map<string, LinkTableEntry[]>();
  let last = i + 2;
  for (let k = i + 2; k < lines.length; k++) {
    const m = lines[k].match(/^\[(\d+)\]\s+(.*)$/);
    if (!m) break;
    const urls = m[2].match(/\[URL\d+\]/g) ?? [];
    if (!entries.has(m[1])) entries.set(m[1], []);
    entries.get(m[1])!.push({ urls, line: k + 1, raw: m[2] });
    last = k + 1;
  }
  return { from: i + 1, to: last, entries };
}

// Footnote references "[7]" in a text (not "[URL7]", not "[[URL7]]").
export const footnoteRefs = (text: string): string[] => [...text.matchAll(/(?<!\[)\[(\d{1,3})\](?!\])/g)].map((m) => m[1]);
export const directUrls = (text: string): string[] => [...new Set(text.match(/\[URL\d+\]/g) ?? [])];

// Code-unit offset of the start of each line (index = line - 1); a final entry = text length.
export function lineStarts(text: string): number[] {
  const off = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') off.push(i + 1);
  return off;
}

export type EnvelopeKind = 'header' | 'body' | 'linkTable' | 'trailer' | 'fence';
export interface EnvelopePart { kind: EnvelopeKind; start: number; end: number; fromLine: number; toLine: number }

// Splits the text into consecutive parts covering every code unit exactly once:
// header (## Zpráva … ```text line incl. newline), body, linkTable (Links: … last [n] entry incl. newline),
// trailer (anything between the link table and the closing fence, e.g. blank lines), fence (closing ``` line).
export function envelope(text: string): EnvelopePart[] {
  const lines = toLines(text);
  const st = lineStarts(text);
  const open = lines.findIndex((l) => l === '```text');
  if (open < 0) throw new Error('chybí ```text');
  const close = lines.length - 1;
  if (lines[close] !== '```') throw new Error('chybí uzavírací ```');
  const lineEnd = (ln: number) => Math.min(st[ln] ?? text.length, text.length); // end of 1-based line ln incl. its newline
  const headerEnd = lineEnd(open + 1);
  const fenceStart = st[close];
  const lt = linkTable(lines);
  const parts: EnvelopePart[] = [{ kind: 'header', start: 0, end: headerEnd, fromLine: 1, toLine: open + 1 }];
  if (lt) {
    parts.push({ kind: 'body', start: headerEnd, end: st[lt.from - 1], fromLine: open + 2, toLine: lt.from - 1 });
    parts.push({ kind: 'linkTable', start: st[lt.from - 1], end: lineEnd(lt.to), fromLine: lt.from, toLine: lt.to });
    if (lineEnd(lt.to) < fenceStart) parts.push({ kind: 'trailer', start: lineEnd(lt.to), end: fenceStart, fromLine: lt.to + 1, toLine: close });
  } else {
    parts.push({ kind: 'body', start: headerEnd, end: fenceStart, fromLine: open + 2, toLine: close });
  }
  parts.push({ kind: 'fence', start: fenceStart, end: text.length, fromLine: close + 1, toLine: close + 1 });
  for (let i = 1; i < parts.length; i++) if (parts[i].start !== parts[i - 1].end) throw new Error('obálka nepokrývá text souvisle');
  if (parts.at(-1)!.end !== text.length || parts.map((p) => text.slice(p.start, p.end)).join('') !== text) throw new Error('obálka nerekonstruuje text');
  return parts;
}

export const bodyPart = (text: string): EnvelopePart => envelope(text).find((p) => p.kind === 'body')!;
