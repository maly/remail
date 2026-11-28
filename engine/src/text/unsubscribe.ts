// Detection of the unsubscribe link of a newsletter (V0.2 "Odhlášení newsletteru",
// .devdoc/ReMail_V0.2_Odhlaseni_newsletteru_zadani.md §2). Local, deterministic, no model, no network, on the original
// Gmail message BEFORE any masking. Sources in the order of reliability:
//   1. the List-Unsubscribe header (RFC 2369; only http(s) entries – a mailto: entry would need a sent mail);
//   2. an <a href> of the HTML part whose text, alt or title says "unsubscribe" (or whose block says it, or whose target
//      path does);
//   3. an http(s) URL of the plain text on the line of such a phrase (or on the next non-empty line).
// The targets often carry a personal token: like every link of the HTML part they are never stored or logged – only
// their HMAC (linkId) is kept with the message and the target is read again from the original on the reader's click.
import { find } from 'linkifyjs';
import { messageFields } from '../../../src/message.js';
import { extractMessageLinks, httpTarget, type ExtractedLink } from './links.ts';

export const UNSUBSCRIBE_VERSION = 1;

export type UnsubscribeSource = 'header' | 'html' | 'text';
export interface UnsubscribeCandidate { href: string; source: UnsubscribeSource }

// Matching runs on lower-case text without diacritics (NFD, combining marks removed).
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

// A phrase that means "stop the subscription" in any text (anchor, block, plain line). Czech "odhlásit" alone also means
// "sign out", so it counts only together with the subscription it ends; see SHORT_ANCHOR for a bare footer link.
const PHRASE = new RegExp([
  'unsubscrib\\w*', '\\bunsub\\b', '\\bopt[ -]?out\\b',
  'odhlas\\w* (se )?(z |ze )?(odber\\w*|newslett\\w*|zasilani\\w*|zasilan\\w*|novinek|e-?mail\\w*)',
  'odhlaste se', 'zrus\\w* (si )?odber\\w*', 'zrusenie odberu', 'odhlasit odber', 'odhlasenie z odberu',
  '\\babmelden\\b', '\\babbestellen\\b', 'newsletter abbestellen', 'desabonn\\w*', 'desinscri\\w*', 'desuscrib\\w*',
  'darse de baja', 'cancelar (la )?suscripcion', 'disiscriv\\w*', 'annulla (l.)?iscrizione', 'cancella iscrizione',
  '\\bwypisz\\b', 'rezygnuj\\w*', 'uitschrijven', '\\bafmelden\\b',
].join('|'));
// The whole visible text of a short footer link.
const SHORT_ANCHOR = /^(odhlasit( se)?|odhlaseni|odhlasit odber|zrusit odber|unsubscribe( here)?|abmelden|odhlasit se zde)[.!]?$/;
// The target path itself names the action (a footer link with an icon or a "click here" text).
const HREF_PATH = /\/(unsubscrib\w*|unsub|opt-?out|odhlas\w*|odhlaseni|abmelden|desabonn\w*|desinscri\w*)(\b|[/?#._-])/i;

export const isUnsubscribePhrase = (text: string): boolean => PHRASE.test(fold(text));

interface Header { name: string; value: string }

// <https://…>, <mailto:…> entries of a List-Unsubscribe value; only http(s).
export function headerTargets(value: string): string[] {
  const out: string[] = [];
  for (const m of value.matchAll(/<([^<>]*)>/g)) {
    const h = httpTarget(m[1].replace(/\s+/g, ''));
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

function headersOf(message: unknown): Header[] {
  const h = (message as { payload?: { headers?: unknown } } | null)?.payload?.headers;
  return Array.isArray(h) ? h.filter((x): x is Header => typeof x?.name === 'string' && typeof x?.value === 'string') : [];
}

// Strength of an HTML link as an unsubscribe link: 3 own text/alt/title, 2 the block around it, 1 the target path; 0 none.
function htmlScore(l: ExtractedLink): number {
  const own = [...l.texts, ...l.alts, ...l.titles];
  if (own.some((t) => isUnsubscribePhrase(t) || SHORT_ANCHOR.test(fold(t)))) return 3;
  if (l.contexts.some(isUnsubscribePhrase)) return 2;
  let path = '';
  try { path = new URL(l.href).pathname; } catch { /* httpTarget already validated */ }
  return HREF_PATH.test(path) ? 1 : 0;
}

// http(s) URLs written out in the plain text on (or right after) a line with the phrase.
function textTargets(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const urls = (line: string) => find(line, 'url').map((m) => httpTarget(m.value)).filter((h): h is string => h !== null);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isUnsubscribePhrase(lines[i])) continue;
    let found = urls(lines[i]);
    if (!found.length) {
      const next = lines.slice(i + 1).find((l) => l.trim() !== '');
      if (next !== undefined) found = urls(next);
    }
    for (const h of found) if (!out.includes(h)) out.push(h);
  }
  return out;
}

// Every unsubscribe target of the message, the most reliable first (duplicates keep their first source). Never throws on
// a malformed message: a part that cannot be read just contributes nothing.
export function unsubscribeCandidates(message: unknown): UnsubscribeCandidate[] {
  const out: UnsubscribeCandidate[] = [];
  const add = (href: string, source: UnsubscribeSource) => { if (!out.some((c) => c.href === href)) out.push({ href, source }); };
  for (const h of headersOf(message)) if (h.name.toLowerCase() === 'list-unsubscribe') for (const t of headerTargets(h.value)) add(t, 'header');
  try {
    const scored = extractMessageLinks(message).links.map((l, i) => ({ l, i, s: htmlScore(l) })).filter((x) => x.s > 0);
    scored.sort((a, b) => b.s - a.s || a.i - b.i);
    for (const x of scored) add(x.l.href, 'html');
  } catch { /* malformed HTML part */ }
  try {
    const body = messageFields(message).body;
    if (typeof body === 'string') for (const t of textTargets(body)) add(t, 'text');
  } catch { /* malformed MIME */ }
  return out;
}

export const findUnsubscribe = (message: unknown): UnsubscribeCandidate | null => unsubscribeCandidates(message)[0] ?? null;
