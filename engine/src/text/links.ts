// Link extraction from the HTML part of a message (korekce extrakce odkazů, .devdoc/ReMail_Engine_0.1_korekce_odkazy.md).
// Independent of the choice of the text representation (src/message.js, rules A/B/C stay unchanged): every inline
// text/html part of the Gmail payload is parsed and the targets of <a href> are collected with their semantic context
// (visible text, alt of a clickable image, title / aria-label, text of the nearest enclosing block). Only http(s)
// targets; images, tracking pixels, styles and other passive resources are never collected. Deterministic, no AI,
// no network. The result carries hrefs and mail text: it lives in memory only and is never persisted or logged.
import { createHmac } from 'node:crypto';
import { DomUtils, parseDocument } from 'htmlparser2';
import type { AnyNode, Element } from 'domhandler';
import { decodeBody, isAttachment } from '../../../src/message.js';

export const LINK_EXTRACTION_VERSION = 1;

export interface ExtractedLink {
  href: string;            // the original target (entities decoded, trimmed), never persisted
  texts: string[];         // visible text of the anchor(s)
  alts: string[];          // alt of images inside the anchor (clickable image / button)
  titles: string[];        // title / aria-label of the anchor or its images
  contexts: string[];      // text of the nearest enclosing block that says more than the anchor itself
}

export interface LinkExtraction { links: ExtractedLink[]; htmlParts: number; partial: boolean }

const MAX_PIECE = 300;          // raw context cap (characters) before sanitization
const MAX_CONTEXT_BLOCK = 240;  // a block with more text than this is too broad to describe one link
const MAX_PER_KIND = 3;

const collapse = (s: string) => s.replace(/[\s ​-‍⁠﻿͏]+/g, ' ').trim();
const clip = (s: string) => (s.length > MAX_PIECE ? s.slice(0, MAX_PIECE) : s);
const isElement = (n: AnyNode | null): n is Element => !!n && (n.type === 'tag' || n.type === 'script' || n.type === 'style');

// Text of a node without <script>/<style> content and without the targets of nested anchors.
function textOf(n: AnyNode): string {
  if (n.type === 'text') return (n as unknown as { data: string }).data;
  if (n.type === 'script' || n.type === 'style' || n.type === 'comment') return '';
  const children = (n as { children?: AnyNode[] }).children;
  return children ? children.map(textOf).join(' ') : '';
}

// textOf with an early exit once `limit` characters are collected: the walk up the ancestors of every anchor stays
// linear in practice even for a huge newsletter table (a block that long is too broad anyway).
function boundedText(n: AnyNode, limit: number): string {
  const parts: string[] = [];
  let len = 0;
  const walk = (x: AnyNode): void => {
    if (len > limit) return;
    if (x.type === 'text') { const d = (x as unknown as { data: string }).data; parts.push(d); len += d.trim().length; return; }
    if (x.type === 'script' || x.type === 'style' || x.type === 'comment') return;
    for (const c of (x as { children?: AnyNode[] }).children ?? []) { walk(c); if (len > limit) return; }
  };
  walk(n);
  return parts.join(' ');
}

// Only an absolute http(s) URL is a link target; javascript:, data:, mailto:, relative and fragment links are not.
export function httpTarget(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const href = raw.trim();
  if (!/^https?:\/\//i.test(href) || href.length > 8192) return null;
  try {
    new URL(href);
  } catch {
    return null;
  }
  return href;
}

// The nearest ancestor block whose text adds something to the anchor text (product heading, price, perex). Stops at the
// first ancestor that is too broad: then the context is unknown and nothing is guessed.
function contextOf(a: Element, anchorText: string): string | null {
  for (let p = a.parent; isElement(p as AnyNode | null); p = (p as Element).parent) {
    const el = p as Element;
    if (el.name === 'body' || el.name === 'html') return null;
    const t = collapse(boundedText(el, MAX_CONTEXT_BLOCK * 4));
    if (t.length > MAX_CONTEXT_BLOCK) return null;
    if (t && t !== anchorText) return t;
  }
  return null;
}

function addTo(list: string[], value: string): void {
  const v = clip(collapse(value));
  if (v && !list.includes(v) && list.length < MAX_PER_KIND) list.push(v);
}

// Links of one HTML document in document order, deduplicated by target.
export function linksFromHtml(html: string, into: Map<string, ExtractedLink> = new Map()): Map<string, ExtractedLink> {
  const doc = parseDocument(html, { decodeEntities: true });
  for (const a of DomUtils.getElementsByTagName('a', doc.children, true)) {
    const href = httpTarget(a.attribs?.href);
    if (!href) continue;
    let e = into.get(href);
    if (!e) {
      e = { href, texts: [], alts: [], titles: [], contexts: [] };
      into.set(href, e);
    }
    const text = collapse(textOf(a));
    addTo(e.texts, text);
    for (const img of DomUtils.getElementsByTagName('img', a.children, true)) {
      addTo(e.alts, img.attribs?.alt ?? '');
      addTo(e.titles, img.attribs?.title ?? '');
    }
    addTo(e.titles, a.attribs?.title ?? '');
    addTo(e.titles, a.attribs?.['aria-label'] ?? '');
    const ctx = contextOf(a, text);
    if (ctx) addTo(e.contexts, ctx);
  }
  return into;
}

interface MimePart { mimeType?: string; filename?: string; headers?: Array<{ name: string; value: string }>;
  body?: { data?: string; size?: number }; parts?: MimePart[] }

// All inline text/html parts of a Gmail `format=full` message. A part whose body Gmail moved out of line is not
// fetched (no further API call): the extraction is then marked partial.
export function extractMessageLinks(message: unknown): LinkExtraction {
  const payload = (message as { payload?: MimePart } | null)?.payload;
  const map = new Map<string, ExtractedLink>();
  let htmlParts = 0, partial = false;
  const walk = (part: MimePart | undefined) => {
    if (!part || isAttachment(part)) return;
    const type = (part.mimeType ?? '').toLowerCase();
    if (type.startsWith('multipart/')) { for (const c of part.parts ?? []) walk(c); return; }
    if (type !== 'text/html') return;
    if (!part.body?.data) { if ((part.body?.size ?? 0) > 0) partial = true; return; }
    htmlParts++;
    linksFromHtml(decodeBody(part), map);
  };
  walk(payload);
  return { links: [...map.values()], htmlParts, partial };
}

// Stable identity of a link target without storing it: HMAC-SHA256 under the engine's local key.
export const linkId = (key: Buffer, href: string): string => createHmac('sha256', key).update(href, 'utf8').digest('base64url');
