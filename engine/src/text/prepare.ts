// Provenance: spike/t18/scripts/input-t18.mjs sha256 338d112a48ce9e4c5c75c8b840dcc78f1545801360c8e10d436a8daa338f40a8
//             (isBareDomain, SENSITIVE_URL, createSubstitution)
//             spike/t20/scripts/corpus-t20.mjs sha256 6b4bca858259093a8db5051e18cf333a948c73c4a87e6789b9660cf3023a67ea
//             (prepareInput: order of steps, propagation, leak checks)
// changes: numbering of [URLk] is per MESSAGE (first occurrence from → subject → body), not per corpus (D3); the
//          editor input renumbers globally (render.ts). New step 1 (escape.ts: reserved marks). Leak failure hides the
//          content instead of stopping the run. A link is also `sensitive` when its scheme is not http(s), it carries
//          user:pass@ or control characters (never clickable). Pure functions, no I/O.
import { find } from 'linkifyjs';
import { normalizeText, prepareAiText } from '../../../src/mask.js';
import type { LocalLink, PreparedHtmlLink, PreparedMessage, RawMessage } from '../types.ts';
import { escapeFence, neutralizeReserved, singleLine } from './escape.ts';
import { linkId, type ExtractedLink } from './links.ts';
import { DANGLING_SCHEME, PICKUP_CONTEXT, isAuthSubject, propagateSecrets, redactField } from './secrets.ts';

export const PREP_VERSION = 2;            // 2: KEYWORD_CODE_EXTRA (review O8)
export const CONTENT_FAILED_TEXT = '[Obsah zprávy se nepodařilo načíst.]';
export const LEAK_TEXT = '[Obsah zprávy nelze bezpečně předat.]';
export const LEAK_SUBJECT = '[Předmět nelze bezpečně předat.]';
export const LEAK_FROM = '[Odesílatele nelze bezpečně předat.]';

// A token is a bare domain name (kept readable: sender names, a domain as the subject of a message) when it has no
// scheme, no path beyond "/", no query and no fragment.
export const isBareDomain = (value: string): boolean => !/^[a-z][a-z0-9+.-]*:/i.test(value) && /^[^/?#]+\/?$/.test(value);

// URLs that must never become clickable: sign-in, verification, reset, magic links, unsubscribe/opt-out.
const SENSITIVE_URL = /(?<![a-z-])(unsubscribe|unsub|odhlas[a-z]*|opt-?out|log-?in|sign-?in|verify|verification|confirm[a-z]*|potvr[a-z]*|reset|password|heslo|magic|token|auth|oauth|session|otp|passcode|one-?time)(?![a-z-])/i;
const UNSAFE_HREF = /[\u0000-\u001f\u007f-\u009f\s]/u;
export function isSensitiveHref(href: string): boolean {
  if (SENSITIVE_URL.test(href) || UNSAFE_HREF.test(href) || !/^https?:\/\//i.test(href)) return true;
  try {
    const u = new URL(href);
    return u.username !== '' || u.password !== '';
  } catch {
    return true;
  }
}

export interface Substitution {
  substitute(text: string): string;
  readonly links: LocalLink[];
}

// Per-message reversible substitution: every URL recognised by linkifyjs except a bare domain becomes [URLk];
// the same href shares its number.
export function createSubstitution(): Substitution {
  const byHref = new Map<string, LocalLink>();
  const links: LocalLink[] = [];
  return {
    links,
    substitute(text: string): string {
      const s = String(text ?? '');
      let out = '', pos = 0;
      for (const m of find(s).filter((x) => x.type === 'url')) {
        out += s.slice(pos, m.start);
        pos = m.end;
        if (isBareDomain(m.value)) { out += m.value; continue; }
        let e = byHref.get(m.href);
        if (!e) {
          e = { local: links.length + 1, href: m.href, sensitive: isSensitiveHref(m.href) };
          byHref.set(m.href, e);
          links.push(e);
        }
        out += `[URL${e.local}]`;
      }
      return out + s.slice(pos);
    },
  };
}

// Leak check of one final field (architecture §8.1 step 5).
function leaks(text: string, secrets: string[], maxLocal: number): boolean {
  if (/[a-z][a-z0-9+.-]*:\/\//i.test(text)) return true;
  if (find(text).some((u) => u.type === 'url' && !isBareDomain(u.value))) return true;
  const bare = text.replace(/\[URL\d+\]/g, ' ');
  if (secrets.some((sec) => sec.length >= 4 && bare.includes(sec))) return true;
  for (const m of text.matchAll(/\[URL(\d+)\]/g)) { const k = Number(m[1]); if (k < 1 || k > maxLocal) return true; }
  return false;
}

interface Redacted { from: string; subject: string; body: string; links: LocalLink[]; secrets: string[] }

// Steps 1–4: neutralization, URL substitution, secret redaction, propagation, normalization.
function redactMessage(raw: RawMessage, isAuth: boolean): Redacted {
  const sub = createSubstitution();
  const pickupContext = PICKUP_CONTEXT.test(`${raw.subject ?? ''}\n${raw.body ?? ''}`);
  const subst = (t: string) => sub.substitute(neutralizeReserved(t)).replace(DANGLING_SCHEME, '');
  const from0 = subst(raw.from ?? '');
  const subject0 = subst(raw.subject ?? '');
  const body0 = raw.contentStatus === 'failed' ? '' : subst(raw.body ?? '');
  const rs = redactField(subject0, { isAuth, pickupContext });
  const rb = redactField(body0, { isAuth, pickupContext });
  const secrets = [...rs.secrets, ...rb.secrets];
  // URLs whose href carries a redacted secret are never clickable.
  for (const l of sub.links) if (secrets.some((sec) => sec.length >= 4 && l.href.includes(sec))) l.sensitive = true;
  return {
    from: singleLine(normalizeText(propagateSecrets(from0, secrets))).trim(),
    subject: singleLine(normalizeText(propagateSecrets(rs.text, secrets))).trim(),
    body: escapeFence(normalizeText(propagateSecrets(rb.text, secrets))),
    links: sub.links,
    secrets,
  };
}

export function prepareMessage(raw: RawMessage, o: { isAuth: boolean }): PreparedMessage {
  const isAuth = o.isAuth || isAuthSubject(raw.subject ?? '');
  const r = redactMessage(raw, isAuth);
  const n = r.links.length;
  const bad = { from: leaks(r.from, r.secrets, n), subject: leaks(r.subject, r.secrets, n), body: leaks(r.body, r.secrets, n) };
  const failed = bad.from || bad.subject || bad.body;
  return {
    seq: raw.seq,
    prepVersion: PREP_VERSION,
    isAuth,
    from: bad.from ? LEAK_FROM : r.from,
    subject: bad.subject ? LEAK_SUBJECT : r.subject,
    body: failed ? '' : r.body,
    links: r.links.map((l) => ({ ...l })),
    leak: failed ? 'failed' : 'ok',
  };
}

// Jev input (architecture §8.1): steps 1 and 3–4 with isAuth = AUTH_SUBJECT and flat [URL] masking from
// prepareAiText (L0 v3 configuration). The secrets of the whole message are propagated into both fields.
// Passing { subject, body } of this result to src/jev.js buildRequest with the default redact gives the same text
// (prepareAiText is idempotent on it: no URL is left and normalization is idempotent).
export function jevText(raw: RawMessage): { subject: string; body: string } {
  const isAuth = isAuthSubject(raw.subject ?? '');
  const pickupContext = PICKUP_CONTEXT.test(`${raw.subject ?? ''}\n${raw.body ?? ''}`);
  const secrets: string[] = [];
  const redact = (t: string) => { const r = redactField(t, { isAuth, pickupContext }); secrets.push(...r.secrets); return r.text; };
  const subject = prepareAiText(neutralizeReserved(raw.subject ?? ''), redact);
  const body = raw.contentStatus === 'failed' ? '' : prepareAiText(neutralizeReserved(raw.body ?? ''), redact);
  return { subject: propagateSecrets(subject, secrets), body: propagateSecrets(body, secrets) };
}

// Final leak check of the exact Jev input (review C1): the same check as the editor fields. jevText masks only URLs
// that linkifyjs recognizes, so an unrecognized "scheme://…" URI (otpauth://…?secret=…) would otherwise reach Jev and
// its stored request. The Jev text carries flat [URL] tokens only, so any [URLn] is a leak as well.
export function jevInputSafe(state: { subject: string; body: string }): boolean {
  return !leaks(state.subject, [], 0) && !leaks(state.body, [], 0);
}

// Local detail of an authentication message (architecture §8.2): codes and links extracted at request time from the
// local original by the same rules as step 3 (isAuth = true). Nothing is stored.
export function extractAuthSecrets(raw: RawMessage): { codes: string[]; links: LocalLink[] } {
  const r = redactMessage(raw, true);
  return { codes: [...new Set(r.secrets)], links: r.links.map((l) => ({ ...l })) };
}

// ── links of the HTML part (korekce odkazů) ─────────────────────────────────────────────────────────────────────

export const MAX_HTML_LINKS = 40;           // per message; links with a description first, then document order
const MAX_LABEL_PIECE = 120;                // characters of one sanitized piece of context
const NO_LABEL = '(bez popisku)';

const cut = (s: string, n: number) => {
  const cps = [...s];
  return cps.length > n ? `${cps.slice(0, n - 1).join('').trimEnd()}…` : s;
};

// One piece of link context → text safe for the editor, or null. The same steps as a message field: reserved marks
// neutralized, every URL removed (a visible URL says nothing about the purpose and could carry a token), secrets
// redacted and propagated, final leak check. A piece without any letter or digit says nothing and is dropped.
function cleanPiece(raw: string, o: { pickupContext: boolean; secrets: string[] }): string | null {
  const s = singleLine(neutralizeReserved(raw));
  let out = '', pos = 0;
  for (const m of find(s).filter((x) => x.type === 'url')) {
    out += s.slice(pos, m.start);
    pos = m.end;
    if (isBareDomain(m.value)) out += m.value;
  }
  out = (out + s.slice(pos)).replace(DANGLING_SCHEME, '');
  const r = redactField(out, { isAuth: false, pickupContext: o.pickupContext });
  const text = cut(normalizeText(propagateSecrets(r.text, [...o.secrets, ...r.secrets])).replace(/\s+/g, ' ').trim(), MAX_LABEL_PIECE);
  if (!/[\p{L}\p{N}]/u.test(text.replace(/\[KÓD\]/g, ''))) return null;
  if (leaks(text, [...o.secrets, ...r.secrets], 0)) return null;
  return text;
}

// Links of the HTML part of one message prepared for the editor input: sensitive targets (sign-in, unsubscribe,
// tokens, credentials, a redacted secret of the message) are left out because they never become clickable; the
// context is sanitized piece by piece; at most MAX_HTML_LINKS links. Authentication messages get none (their links are
// served only by the local detail). The result keeps `href` in memory for matching with the text links of the message.
export function prepareHtmlLinks(raw: RawMessage, o: { isAuth: boolean }, extracted: ExtractedLink[], key: Buffer):
  { links: PreparedHtmlLink[]; dropped: number } {
  const isAuth = o.isAuth || isAuthSubject(raw.subject ?? '');
  if (isAuth || raw.contentStatus === 'failed') return { links: [], dropped: 0 };
  const { secrets } = redactMessage(raw, false);
  const pickupContext = PICKUP_CONTEXT.test(`${raw.subject ?? ''}
${raw.body ?? ''}`);
  const ctx = { pickupContext, secrets };
  const all: PreparedHtmlLink[] = [];
  for (const e of extracted) {
    if (isSensitiveHref(e.href) || secrets.some((sec) => sec.length >= 4 && e.href.includes(sec))) continue;
    const kinds: Array<[string, string[]]> = [['odkaz', e.texts], ['obrázek', e.alts], ['popis', e.titles], ['okolí', e.contexts]];
    const parts: string[] = [];
    const pieces: string[] = [];
    for (const [name, values] of kinds) {
      const clean = [...new Set(values.map((v) => cleanPiece(v, ctx)).filter((v): v is string => !!v))]
        .filter((v) => !pieces.includes(v));
      if (!clean.length) continue;
      pieces.push(...clean);
      parts.push(`${name} ${clean.map((v) => `„${v}“`).join(', ')}`);
    }
    all.push({ href: e.href, id: linkId(key, e.href), line: parts.length ? parts.join(' · ') : NO_LABEL, pieces });
  }
  const keep = new Set([...all.filter((l) => l.pieces.length), ...all.filter((l) => !l.pieces.length)].slice(0, MAX_HTML_LINKS));
  return { links: all.filter((l) => keep.has(l)), dropped: all.length - keep.size };
}
