import { find } from 'linkifyjs';

export const URL_TOKEN = '[URL]';

// Data Mangling v1: the only rule is "replace every recognised URL with [URL]".
// Returns the masked text, the number of replacements and diff segments built
// directly from the match offsets (no separate diff algorithm needed).
export function maskUrls(text) {
  const matches = find(text).filter((m) => m.type === 'url');
  const segments = [];
  let pos = 0;
  for (const m of matches) {
    if (m.start > pos) segments.push({ text: text.slice(pos, m.start) });
    segments.push({ original: text.slice(m.start, m.end), masked: URL_TOKEN });
    pos = m.end;
  }
  if (pos < text.length) segments.push({ text: text.slice(pos) });
  const masked = segments.map((s) => (s.original !== undefined ? s.masked : s.text)).join('');
  return { masked, count: matches.length, segments };
}

// Invisible characters that e-mail templates use as preheader padding (CGJ, soft hyphen, zero-width
// space/non-joiner/joiner, word joiner). They only make a line "blank"; inside content they are kept
// (ZWJ joins emoji, ZWNJ matters in some scripts). \s already covers NBSP and the BOM.
const PADDING = '\\u034f\\u00ad\\u200b-\\u200d\\u2060';
const BLANK_OR_QUOTE = new RegExp(`^[\\s>${PADDING}]*$`);
const BLANK_OR_QUOTE_PLAIN = /^[\s>]*$/;
// Leading whitespace is structural only on list items, table rows and lines continuing them.
const LIST_ITEM = /^(?:[-*+•·–]|\d{1,3}[.)]|[a-zA-Z]\))\s/;
const TABLE_ROW = /\||\t|\S {2,}\S/;

// Deterministic, idempotent clean-up of formatting ballast in text sent to an AI model. Works on real
// control characters of an already parsed string; a literal backslash + "n" is ordinary text.
// 1. CRLF/CR -> LF; 2. lines of only whitespace and quote markers (">", "> >", ">>>") become blank;
// 3. trailing whitespace goes, leading whitespace too unless the line is a list item, a table row
// or an indented continuation of one; 4. runs of blank lines -> one blank line; 5. trim the text.
// Interior whitespace is never touched (column alignment). `invisiblePadding: false` exists only to
// measure the share of that rule.
export function normalizeText(text, { invisiblePadding = true } = {}) {
  const blank = invisiblePadding ? BLANK_OR_QUOTE : BLANK_OR_QUOTE_PLAIN;
  const out = [];
  let prevStructural = false;
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (blank.test(raw)) {
      out.push('');
      prevStructural = false;
      continue;
    }
    const line = raw.trimEnd();
    const content = line.trimStart();
    const structural = LIST_ITEM.test(content) || TABLE_ROW.test(content) || (content.length < line.length && prevStructural);
    out.push(structural ? line : content);
    prevStructural = structural;
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// The shared preprocessor of every AI input (Jev L0, editorial runs): URL masking on the original text,
// then an optional extra redaction (e.g. one-time codes) on the masked text, normalization last, so
// masking and redaction see exactly the text they saw before normalization existed.
export function prepareAiText(text, redact = (s) => s) {
  return normalizeText(redact(maskUrls(String(text ?? '')).masked));
}
