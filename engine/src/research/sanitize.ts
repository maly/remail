// Sanitization of everything the research agent receives (V0.2 "Zjisti víc", taken over from the verified experiment
// experiments/zjisti-vic/sanitize.mjs). Three jobs:
//   1. sanitizeUrl: keep only public content URLs (no click trackers, unsubscribe/manage links, personal tokens) and
//      strip tracking parameters. The editor's choice of links is a whitelist, not a security check: every URL still
//      passes through here.
//   2. scrubText: personal names (greetings, terms derived from the mailbox addresses), e-mail addresses → placeholders.
//   3. assertClean: final guard; a prompt that still contains a private term, an e-mail address, a Gmail link or a
//      forbidden identifier (account, Gmail id) is refused and nothing is sent.

// Query parameters that only carry tracking/attribution; dropped, the rest of the URL is kept.
const TRACKING_PARAM = /^(utm_[a-z_]+|mc_[ce]id|_hsenc|_hsmi|mkt_tok|fbclid|gclid|dclid|msclkid|yclid|igshid|ref|ref_src|source|s_cid|cmpid|trk|oly_[a-z_]+|vero_[a-z_]+|ck_subscriber_id|_kx|sc_[a-z_]+|campaign|medium)$/i;

// Hosts of e-mail click trackers / redirectors (subdomain labels typical for ESP link tracking).
const TRACKER_LABEL = /^(email|e|em|click|clicks|link|links|track|tracking|trk|mg|t|url\d*|r|ablink|sendgrid|mandrill|refer|referral)$/i;
const TRACKER_HOST = /(^|\.)(list-manage\.com|mailchi\.mp|sendgrid\.net|mandrillapp\.com|hubspotlinks\.com|hs-sites\.com|mailgun\.org|seurl\.cz|sparkpostmail\.com|cmail\d+\.com|createsend\d*\.com|substack\.com|beehiiv\.com|convertkit-mail\d*\.com|ck\.page|kit\.com|klclick\d*\.com|exacttarget\.com|rs6\.net|mjt\.lu|tldrnewsletter\.com)$/i;
const PRIVATE_HOST = /(^|\.)(mail\.google\.com|accounts\.google\.com|docs\.google\.com|drive\.google\.com|calendar\.google\.com)$/i;
const PRIVATE_PATH = /(unsubscribe|optout|opt-out|preferences|\/manage\b|manage[-_]?subscription|email[-_]?settings|\/redirect|\/click|\/track|\/maps\b|\/refer)/i;
const SHORT_TRACK_SEGMENT = new Set(['c', 't', 'ls', 'u', 'l', 'r', 'e', 'ss', 'wf', 'f']);

// A path segment or query value that looks like a personal token (long, mixed letters and digits).
const tokenLike = (s: string) => s.length >= 24 && /[A-Za-z]/.test(s) && /\d/.test(s);

const safeDecode = (s: string): string => {
  try { return decodeURIComponent(s); } catch { return s; }
};

export type SanitizedUrl = { ok: true; url: string } | { ok: false; reason: string };

export function sanitizeUrl(href: string): SanitizedUrl {
  let u: URL;
  try { u = new URL(href); } catch { return { ok: false, reason: 'invalid' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: 'scheme' };
  if (u.username || u.password) return { ok: false, reason: 'userinfo' };
  const host = u.hostname.toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[') || host === 'localhost') return { ok: false, reason: 'ip_or_local' };
  if (PRIVATE_HOST.test(host) || (host.endsWith('google.com') && u.pathname.startsWith('/maps'))) return { ok: false, reason: 'private_service' };
  const labels = host.split('.');
  if (TRACKER_HOST.test(host) || (labels.length > 2 && TRACKER_LABEL.test(labels[0]))) return { ok: false, reason: 'tracker_host' };
  if (PRIVATE_PATH.test(u.pathname)) return { ok: false, reason: 'private_path' };
  const segments = u.pathname.split('/').filter(Boolean);
  if (segments.length > 1 && SHORT_TRACK_SEGMENT.has(segments[0].toLowerCase())) return { ok: false, reason: 'tracker_path' };
  if (segments.some((s) => tokenLike(safeDecode(s)))) return { ok: false, reason: 'token_in_path' };
  for (const key of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
  for (const [, value] of u.searchParams) {
    if (value.includes('@')) return { ok: false, reason: 'email_in_query' };
    if (tokenLike(value) || value.length > 64) return { ok: false, reason: 'token_in_query' };
  }
  u.hash = '';
  return { ok: true, url: u.toString() };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (term: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(term)}(?![\\p{L}\\p{N}])`, 'giu');

const URL_SPAN = /<?https?:\/\/[^\s<>]+>?/gi;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const GREETING = /^(\s*(?:hi|hello|hey|dear|ahoj|dobrý den|milý|milá|vážený|vážená)\s+)([^\n,!:]{1,40})([,!:])/gimu;

const FREEMAIL = new Set(['gmail', 'googlemail', 'seznam', 'outlook', 'hotmail', 'yahoo', 'icloud', 'email', 'post', 'centrum', 'volny']);

// Private terms derived from the mailbox addresses (local-part tokens, own domains) plus explicit extra terms;
// longest first, so a longer term is replaced before its parts.
export function privateTerms(accounts: readonly string[], extra: readonly string[] = []): string[] {
  const terms = new Set<string>();
  for (const a of accounts) {
    const [local, domain] = a.toLowerCase().split('@');
    terms.add(a.toLowerCase());
    for (const t of (local ?? '').split(/[._+-]/)) if (t.length >= 3) terms.add(t);
    const label = domain?.split('.')[0];
    if (label && label.length >= 3 && !FREEMAIL.has(label)) terms.add(label);
  }
  for (const t of extra) if (t.trim().length >= 3) terms.add(t.trim().toLowerCase());
  return [...terms].sort((a, b) => b.length - a.length);
}

export function scrubText(text: string, terms: readonly string[]): string {
  let out = text.replace(EMAIL, '[e-mail]').replace(GREETING, '$1[jméno]$3');
  for (const t of terms) out = out.replace(wordRe(t), '[jméno]');
  return out;
}

// Final guard: nothing private may remain in the text sent to the agent. The error names only categories.
export function assertClean(raw: string, terms: readonly string[], extraForbidden: readonly string[] = []): void {
  const hits: string[] = [];
  let decoded = raw;
  try { decoded = decodeURIComponent(raw.replace(/%(?![0-9a-f]{2})/gi, '%25')); } catch { /* keep raw */ }
  const text = `${raw}\n${decoded}`;
  if (/mail\.google\.com/i.test(text)) hits.push('gmail_link');
  if (new RegExp(EMAIL.source, 'u').test(text)) hits.push('email_address');
  // Private terms are checked outside URLs: a sanitized public URL (e.g. news.example.com) may contain a generic token of
  // a mailbox address; e-mail addresses, Gmail links and forbidden identifiers are checked everywhere.
  const prose = text.replace(URL_SPAN, ' ');
  if (terms.some((t) => wordRe(t).test(prose))) hits.push('private_term');
  if (extraForbidden.some((f) => f && text.includes(f))) hits.push('forbidden_identifier');
  if (hits.length > 0) throw new UncleanInputError(hits);
}

export class UncleanInputError extends Error {
  readonly hits: string[];
  constructor(hits: string[]) {
    super(`research input is not clean: ${hits.join(', ')}`);
    this.name = 'UncleanInputError';
    this.hits = hits;
  }
}
