import { convert } from 'html-to-text';
import { find } from 'linkifyjs';
import { maskUrls } from './mask.js';

// html-to-text defaults would append "[href]" after link text and emit image
// sources; both must never reach the plain text (spec §4).
const HTML_OPTIONS = {
  wordwrap: false,
  selectors: [
    { selector: 'a', options: { ignoreHref: true } },
    { selector: 'img', format: 'skip' },
    // keep the original letter case of headings (default would uppercase them)
    ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((selector) => ({ selector, options: { uppercase: false } })),
  ],
};

export function htmlToText(html) {
  return convert(html, HTML_OPTIONS).trim();
}

// Version of the text extraction rules, stored with every newly cached message.
// 1 = before T5 (plain always preferred; records without the field), 2 = branches A/B/C below.
export const TEXT_EXTRACTION_VERSION = 2;

// --- choosing between text/plain and HTML in multipart/alternative (T5 preprocessing) ----------
// text/plain stays the default. HTML is used only when plain is a stub (branches A, B) or plain is
// "dirty" technical ballast while HTML is clean (branch C). Length of HTML alone never decides.
export const STUB_MAX_PLAIN_WORDS = 20; // plain with this many content words or more is never a stub
export const STUB_MIN_HTML_WORDS = 10; // branch A: HTML must carry at least this many content words
export const STUB_MAX_COVERAGE = 0.5; // plain covering this share of HTML words or more is not a stub
export const DIRTY_MIN_PLAIN_BALLAST = 0.25; // branch C: plain is at least 25 % ballast
export const DIRTY_MAX_HTML_BALLAST = 0.05; // branch C: HTML text is below 5 % ballast
export const DIRTY_MIN_RETAINED = 0.8; // branch C: HTML keeps >= 80 % of plain's words outside ballast
const MIN_WORD_LEN = 3;

// Branch B: a "view in browser" stub line (cs/en/de); same wording list as spike/t5/integrity/scan.mjs.
export const STUB_PHRASE =
  /(view (this |it |the )?(email |e-mail |message )?(in|on) (your |a )?(web )?browser|view online|web version|online version|plain[- ]text version|does ?n[o']t support html|having trouble (viewing|reading)|zobrazit v prohlížeči|otevřete v prohlížeči|zobrazit online|webov(á|é) verz|online verz|nezobrazuje se (vám )?správně|im browser (an)?zeigen|webversion|ansicht im browser)/i;

// Technical ballast, measured on the URL-masked text as in T5 (scan.mjs): HTML markup, entities,
// comments and MSO conditionals; CSS rules; long base64 runs.
const MARKUP =
  /(<\/?(div|span|table|tbody|tr|td|th|p|br|img|a|font|style|head|body|html|meta|center|b|i|u|strong|em|ul|ol|li|h[1-6]|o:p|v:\w+)\b[^<>@]{0,200}>|&(nbsp|amp|lt|gt|quot|#\d+);|<!--[\s\S]*?-->|\[if [^\]]*mso[^\]]*\]|\[endif\])/gi;
const CSS = /(@media[^{]*\{[^}]*\}|[.#@a-z0-9_\-\s,:>*\[\]="]+\{[^{}]*:[^{}]*\})/gi;
const B64 = /[A-Za-z0-9+/=]{200,}/g;
// Branch C also needs a sign that plain is a generated template, not code quoted as the topic of
// the message: plain itself STARTS with an HTML document or an HTML comment (seen in real mail:
// itfitness.eu starts with <!DOCTYPE/<html, sofo.cz with <!--). Anchored, so quoted code or long
// tracking URLs inside a normal text never qualify.
const TEMPLATE_MARKER = /^\s*(<!doctype|<html\b|<!--)/i;

const stripBallast = (masked) => masked.replace(MARKUP, ' ').replace(B64, ' ').replace(CSS, ' ');

// Content words: URLs removed, lower-cased, letters/digits only, at least MIN_WORD_LEN long.
export function contentWords(text) {
  let t = text;
  for (const m of find(text).filter((x) => x.type === 'url').reverse()) t = t.slice(0, m.start) + ' ' + t.slice(m.end);
  return (t.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length >= MIN_WORD_LEN);
}

// Share of distinct content words of `of` that also appear in `inText`.
export function coverage(inText, of) {
  const have = new Set(contentWords(inText));
  const want = new Set(contentWords(of));
  if (want.size === 0) return 1;
  let hit = 0;
  for (const w of want) if (have.has(w)) hit++;
  return hit / want.size;
}

// Share of characters of the URL-masked text that are technical ballast.
export function ballastShare(text) {
  const masked = maskUrls(text).masked;
  if (!masked) return 0;
  return 1 - stripBallast(masked).replace(/\s+/g, '').length / masked.replace(/\s+/g, '').length;
}

// Returns 'stub_short_html', 'stub_phrase', 'dirty_plain' or null (= keep plain).
export function htmlReason(plainText, htmlText) {
  const htmlWords = contentWords(htmlText).length;
  if (htmlWords === 0) return null; // image-only HTML never wins
  if (contentWords(plainText).length < STUB_MAX_PLAIN_WORDS && coverage(plainText, htmlText) < STUB_MAX_COVERAGE) {
    if (htmlWords >= STUB_MIN_HTML_WORDS) return 'stub_short_html'; // branch A
    if (STUB_PHRASE.test(plainText)) return 'stub_phrase'; // branch B
  }
  if (
    TEMPLATE_MARKER.test(plainText) &&
    ballastShare(plainText) >= DIRTY_MIN_PLAIN_BALLAST &&
    ballastShare(htmlText) < DIRTY_MAX_HTML_BALLAST &&
    coverage(htmlText, stripBallast(maskUrls(plainText).masked)) >= DIRTY_MIN_RETAINED
  ) {
    return 'dirty_plain'; // branch C
  }
  return null;
}

function header(part, name) {
  const h = (part.headers || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

// Gmail returns base64url bytes. Use them as UTF-8 when they are valid UTF-8,
// otherwise decode with the charset declared in the part's Content-Type.
export function decodeBody(part) {
  const bytes = Buffer.from(part.body.data, 'base64url');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const charset = /charset="?([^";\s]+)"?/i.exec(header(part, 'Content-Type'))?.[1] || 'utf-8';
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes); // unknown charset label
    }
  }
}

export function isAttachment(part) {
  return Boolean(part.filename) || /^\s*attachment/i.test(header(part, 'Content-Disposition'));
}

// Text of the richest non-plain alternative (the last one with text, as before). An out-of-line
// body (body_not_inline) stops the search like before but is only rethrown by the caller when
// plain is empty, so a message that used to come out as plain text never starts failing.
function richAlternative(others) {
  for (const c of [...others].reverse()) {
    let text;
    try {
      text = extractText(c);
    } catch (e) {
      if (e.reason !== 'body_not_inline') throw e;
      return { text: '', error: e };
    }
    if (text) return { text, error: null };
  }
  return { text: '', error: null };
}

// Walks the MIME tree and returns readable plain text of the body.
// Attachments and non-text parts are skipped entirely (never fetched).
export function extractText(part) {
  if (!part || isAttachment(part)) return '';
  const type = (part.mimeType || '').toLowerCase();
  const children = part.parts || [];

  if (type === 'multipart/alternative') {
    // Alternatives carry the same content: prefer text/plain unless it is a stub or ballast.
    const plain = children.find((c) => (c.mimeType || '').toLowerCase() === 'text/plain');
    const others = children.filter((c) => c !== plain);
    const plainText = plain ? extractText(plain) : '';
    const rich = richAlternative(others);
    if (plainText && !(rich.text && htmlReason(plainText, rich.text))) return plainText;
    if (!rich.text && rich.error) throw rich.error;
    return rich.text;
  }
  if (type.startsWith('multipart/')) {
    return children.map(extractText).filter(Boolean).join('\n\n');
  }
  const isText = type === 'text/plain' || type === 'text/html';
  if (!part.body?.data) {
    // Gmail can move a large body text out of line (attachmentId, no data). It is not
    // fetched; fail loudly instead of silently reporting the message as unchanged.
    if (isText && part.body?.size > 0) throw Object.assign(new Error('body text not inline'), { reason: 'body_not_inline' });
    return '';
  }
  if (type === 'text/plain') return decodeBody(part).trim();
  if (type === 'text/html') return htmlToText(decodeBody(part));
  return '';
}

export function messageFields(msg) {
  return {
    date: header(msg.payload, 'Date'),
    from: header(msg.payload, 'From'),
    subject: header(msg.payload, 'Subject'),
    body: extractText(msg.payload),
  };
}
