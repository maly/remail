// Neutralization of reserved marks (architecture §8.1 step 1) and of the Markdown fence in the editor/segmenter input.
// Message text is untrusted: it must not be able to forge the engine's own tokens ([URLn], [KÓD]), the block marks of
// the segmenter (⟦n⟧), the private-use digits used while protecting placeholders, or close the ```text fence.

// Private-use code points that redactProtected (secrets.ts) uses for placeholder digits.
export const PUA_FIRST = 0xE010;
export const PUA_LAST = 0xE019;
const PUA_RE = /[\u{E010}-\u{E019}]/gu;

// Visually similar replacements: the model still reads the text, but it never parses as an engine token. The letters
// of a forged [URLn] become full-width too, so "URL4" can be neither a link token nor a code-like token for redaction.
export function neutralizeReserved(text: string): string {
  return String(text ?? '')
    .replace(PUA_RE, '\u{FFFD}')
    .replace(/\[URL(\d+)\]/giu, '［ＵＲＬ$1］')
    .replace(/\[(KÓD)\]/giu, '［$1］')
    .replace(/⟦/gu, '〚')
    .replace(/⟧/gu, '〛');
}

// "```" inside the fenced body would close the fence (T18 replaced it with "`\u{200B}``"). A run of four or more
// backticks survives that single replaceAll, so every backtick followed by two more gets a zero-width space after it:
// identical to T18 for exactly three backticks, and no run of three survives.
export function escapeFence(text: string): string {
  return text.replace(/`(?=``)/gu, '`\u{200B}');
}

// Header values (sender, subject) occupy one line of the input; line breaks would let them forge headings.
export function singleLine(text: string): string {
  return text.replace(/[\r\n\u{2028}\u{2029}\u0085]+/gu, ' ');
}
