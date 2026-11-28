// Provenance: spike/t22/scripts/blocks-t22.mjs sha256 905063b7460069d53ff562b4de171eba9321d13472a3cddbf962c095df05208f
// changes: TypeScript types; loadBlocks (file I/O) dropped; imports from ./frame.ts. Rules, regular expressions,
//          BLOCKER_VERSION, block view and error messages are unchanged.
//
// T22 §3.2: deterministic block representation P of the message body. A block is a technical, not a semantic unit;
// its boundaries are the candidate cut points. No LLM, no publisher-specific rules, no rules derived from the reference.
//
// Rules (applied to the body lines between the envelope parts, in order):
//  1. Blank lines (whitespace only) separate blocks; the first non-blank line after a blank line starts a block.
//  2. A "marker" line always starts a block: list item (bullet •·*-–—▪◦‣+ or "12." / "12)" / "a)"), Markdown heading
//     (#…), separator (≥ 3 of - = _ * ~ · • ─ ━ alone), table row (starts with |), image marker
//     (View image: / Follow image link: / Caption: / Image: / Obrázek: / Popisek:), a line starting with an emoji,
//     a line that is entirely bold/italic (**…**, __…__, *…*, _…_).
//  3. The line after a heading, separator, entirely-emphasized line or the last line of an image-marker group always
//     starts a block. Consecutive image-marker lines stay in one block.
//  4. Any other line continues the current block only if it is a recognizable continuation of the previous line:
//     (a) it is indented (normalizeText keeps leading whitespace only for list items, tables and their continuations), or
//     (b) it starts with a lowercase letter, with a link placeholder ([URLn], [[URLn]], <[URLn]>, [n]) or with ( ) , . ; : ] , or
//     (c) the previous line is a hard-wrapped line: ≥ 40 code points and not ending with terminal punctuation
//         (. ! ? : … ) " ” » ' or a closing link placeholder).
//     Otherwise it starts a new block.
//
// Whitespace assignment (reversible, unambiguous): block k covers the body from the first code unit of its first line
// up to (excluding) the first code unit of block k+1; i.e. the newline ending its last line and any blank lines that
// follow belong to block k. Block 1 starts at the body start; the last block ends at the body end. Concatenating all
// block ranges yields the body byte-for-byte.
import { bodyPart, envelope, lineStarts, toLines } from './frame.ts';

export const BLOCKER_VERSION = 1;
export const WRAP_MIN = 40;
const BULLET = /^\s*(?:[•·*▪◦‣+–—]|-(?!-))\s+\S/u;
const NUMBERED = /^\s*(?:\d{1,3}[.)]|[a-z][)])\s+\S/u;
const HEADING = /^\s*#{1,6}\s/u;
const SEPARATOR = /^\s*([-=_*~·•─━])(\s*\1){2,}\s*$/u;
const TABLE = /^\s*\|/u;
const IMAGE = /^\s*(?:view image|follow image link|caption|image|obrázek|popisek)\s*:/iu;
const EMOJI_START = /^\s*\p{Extended_Pictographic}/u;
const EMPHASIZED = /^\s*(?:\*\*[^*].*\*\*|__[^_].*__|\*[^*\s][^*]*\*|_[^_\s][^_]*_)\s*$/u;
const LINK_START = /^(?:\[\[?URL\d+\]\]?|<\[URL\d+\]>|\[\d{1,3}\](?!\())/u;
const PUNCT_START = /^[(),.;:\]]/u;
const LOWER_START = /^\p{Ll}/u;
const TERMINAL = /(?:[.!?:…)"”»']|\[\[?URL\d+\]\]?\)?|\[\d{1,3}\])\s*$/u;

export type LineKind = 'separator' | 'heading' | 'table' | 'image' | 'list' | 'emphasized' | 'emoji' | 'text';

export function lineKind(line: string): LineKind {
  if (SEPARATOR.test(line)) return 'separator';
  if (HEADING.test(line)) return 'heading';
  if (TABLE.test(line)) return 'table';
  if (IMAGE.test(line)) return 'image';
  if (BULLET.test(line) || NUMBERED.test(line)) return 'list';
  if (EMPHASIZED.test(line)) return 'emphasized';
  if (EMOJI_START.test(line)) return 'emoji';
  return 'text';
}
const cpLen = (s: string) => Array.from(s).length;

// Decides for one non-blank line whether it starts a new block. Returns the rule name or null (= continuation).
export function startRule(prev: string | null, prevKind: LineKind | null, line: string): string | null {
  if (prev == null) return 'blank';
  const kind = lineKind(line);
  if (kind === 'image' && prevKind === 'image') return null;
  if (kind !== 'text') return kind;
  if (prevKind && ['heading', 'separator', 'emphasized', 'image'].includes(prevKind)) return `after-${prevKind}`;
  if (/^\s/u.test(line)) return null; // (a) indented continuation
  const t = line.trimStart();
  if (LOWER_START.test(t) || LINK_START.test(t) || PUNCT_START.test(t)) return null; // (b)
  if (cpLen(prev.trimEnd()) >= WRAP_MIN && !TERMINAL.test(prev)) return null; // (c) hard-wrapped previous line
  return 'new-line';
}

export interface Block { id: number; start: number; end: number; fromLine: number; toLine: number; rule: string;
  content: string; rawLength: number }
export interface BlockSet { body: { start: number; end: number; fromLine: number; toLine: number }; blocks: Block[] }

// Blocks of one rendered message text. Offsets are UTF-16 code units into the whole text; lines are text lines.
export function makeBlocks(text: string): BlockSet {
  const body = bodyPart(text);
  const st = lineStarts(text);
  const lines = toLines(text);
  const starts: Array<{ offset: number; line: number; rule: string }> = [];
  let prev: string | null = null, prevKind: LineKind | null = null;
  for (let ln = body.fromLine; ln <= body.toLine; ln++) {
    const line = lines[ln - 1];
    if (!line.trim()) { prev = null; prevKind = null; continue; }
    const rule = startRule(prev, prevKind, line);
    if (rule) starts.push({ offset: st[ln - 1], line: ln, rule });
    prev = line; prevKind = lineKind(line);
  }
  if (!starts.length) starts.push({ offset: body.start, line: body.fromLine, rule: 'empty-body' });
  const blocks = starts.map((s, i): Block => {
    const start = i === 0 ? body.start : s.offset;
    const end = i + 1 < starts.length ? starts[i + 1].offset : body.end;
    const raw = text.slice(start, end);
    const lastContentLine = (() => { let l = (i + 1 < starts.length ? starts[i + 1].line : body.toLine + 1) - 1; while (l > s.line && !lines[l - 1].trim()) l--; return l; })();
    return { id: i + 1, start, end, fromLine: s.line, toLine: lastContentLine, rule: i === 0 && s.rule === 'blank' ? 'first' : s.rule,
      content: lines.slice(s.line - 1, lastContentLine).join('\n'), rawLength: raw.length };
  });
  return { body: { start: body.start, end: body.end, fromLine: body.fromLine, toLine: body.toLine }, blocks };
}

// Byte-exact reconstruction check: body from blocks, whole text from envelope + blocks.
export function reconstruct(text: string, { body, blocks }: BlockSet) {
  const env = envelope(text);
  const bodyText = blocks.map((b) => text.slice(b.start, b.end)).join('');
  const contiguous = blocks.every((b, i) => b.start < b.end && (i === 0 ? b.start === body.start : b.start === blocks[i - 1].end)) && blocks.at(-1)!.end === body.end;
  const file = env.map((p) => (p.kind === 'body' ? bodyText : text.slice(p.start, p.end))).join('');
  const contentInRaw = blocks.every((b) => text.slice(b.start, b.end).includes(b.content));
  return { bodyExact: bodyText === text.slice(body.start, body.end), fileExact: Buffer.from(file).equals(Buffer.from(text)), contiguous, contentInRaw };
}

export const BLOCK_MARK = (id: number): string => `⟦${id}⟧`;
// Model view of the blocks (C): envelope header as unnumbered context, every block introduced by ⟦n⟧ on its own
// line followed by its content lines verbatim (blank lines between blocks are implied), then the link table.
export function blockView(text: string, { blocks }: { blocks: Block[] }): string {
  if (/[⟦⟧]/u.test(text)) throw new Error('text obsahuje značku bloku ⟦⟧');
  const env = envelope(text);
  const header = text.slice(env[0].start, env[0].end).replace(/```text\n$/u, '').trimEnd();
  const lt = env.find((p) => p.kind === 'linkTable');
  const out = ['### Technická obálka (kontext, není součástí bloků)', header, '', `### Tělo e-mailu: ${blocks.length} bloků`, ''];
  for (const b of blocks) out.push(BLOCK_MARK(b.id), b.content);
  if (lt) out.push('', '### Tabulka odkazů (technický kontext, není součástí bloků)', text.slice(lt.start, lt.end).trimEnd());
  return out.join('\n');
}
